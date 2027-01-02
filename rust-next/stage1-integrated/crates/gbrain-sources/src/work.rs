//! What goes on by itself: saves go to Git, the store follows Git, and Git is pushed.

use crate::{Inner, Push, Source, files_of, gone, itself, made_from, names};
use gbrain_git::{Base, By, Bytes, Changed, File, InGit, Pushed, Remote, Save, Times, hash};
use gbrain_records::beside::{self, AllWaiting, Held};
use gbrain_records::date_and_time;
use gbrain_records::load::COPIED;
use gbrain_records::files::{Head, OnDisk, Pages, Text, Went};
use gbrain_records::rebuild::Rebuild;
use gbrain_records::rows::{Change, Saving};
use gbrain_records::store::{Error, Result};
use gbrain_records::withdrawals::FOLDER;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime};

pub(crate) fn seconds() -> u64 {
    let since = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH);
    since.map_or(0, |d| d.as_secs())
}
fn now() -> String {
    date_and_time(seconds())
}
/// How many lines only one of them has.
fn lines_apart(a: &[u8], b: &[u8]) -> usize {
    let mut all = HashMap::<&[u8], isize>::new();
    for (text, n) in [(a, 1), (b, -1)] {
        for line in text.split(|c| *c == b'\n') {
            *all.entry(line).or_default() += n;
        }
    }
    all.into_values().map(isize::unsigned_abs).sum()
}
/// The files of those saves that a commit has, and what the last of them says there.
fn files_in(all: &AllWaiting, saves: &[InGit]) -> BTreeMap<String, Option<Bytes>> {
    let mut out = BTreeMap::new();
    let landed: HashSet<&String> = saves.iter().map(|s| &s.id).collect();
    for w in all.values().filter(|w| landed.contains(&w.saving.save.id)) {
        for f in &w.saving.save.files {
            out.extend(f.from.clone().map(|from| (from, None)));
            out.insert(f.path.clone(), f.bytes.clone());
        }
    }
    out
}
/// What the store has to know of files that commits have moved.
#[derive(Default)]
struct Moved {
    /// The new names of those that said that they are private.
    private: BTreeSet<String>,
    /// Those with facts.
    facts: Vec<Went>,
}
/// Of its own for each move of the branch and each `whose`: two sources can be folders of one repository.
pub(crate) fn moved_id(what: &str, at: &str, to: &str, whose: &[&str]) -> String {
    let short = |c: &str| c[..16.min(c.len())].to_string();
    let whose = short(&hash(whose.join("\0").as_bytes()));
    format!("{what}-{}-{}-{whose}", short(to), short(at))
}
/// `now` as if the lines that `was` and `new` differ in had never been changed. Nothing if they aren't there once, as they were written. The first fact on
/// a page comes with its table, and for a new page with all of it, which others can be in by now: then only its row goes.
fn without_change(now: &[u8], was: &[u8], new: &[u8]) -> Option<Vec<u8>> {
    let lines = |text| <[u8]>::split_inclusive(text, |c| *c == b'\n').collect::<Vec<_>>();
    let (now, was, new) = (lines(now), lines(was), lines(new));
    let first = was.iter().zip(&new).take_while(|(a, b)| a == b).count();
    let last = was[first..].iter().rev().zip(new[first..].iter().rev()).take_while(|(a, b)| a == b).count();
    let (was, new) = (&was[first..was.len() - last], &new[first..new.len() - last]);
    if new.is_empty() {
        return None;
    }
    let mut first = new.iter().filter(|l| l.starts_with(b"| 1 |"));
    let row = first.next().filter(|_| was.is_empty() && first.next().is_none());
    let new = row.map_or(new, std::slice::from_ref);
    let mut there = now.windows(new.len()).enumerate().filter(|(_, some)| *some == new).map(|(at, _)| at);
    let at = there.next().filter(|_| there.next().is_none())?;
    Some([&now[..at], was, &now[at + new.len()..]].concat().concat())
}
/// What it says, line by line, without what only marks it.
fn lines(text: &[u8]) -> BTreeSet<&[u8]> {
    let all = text.split(|c| *c == b'\n').map(<[u8]>::trim_ascii);
    all.filter(|l| !l.is_empty() && *l != b"---" && !l.starts_with(b"visibility:"))
        .collect()
}
/// What the pages with these names are called by now, if commits have moved them: that, and the name.
pub fn names_since(
    s: &Source,
    pages: &dyn Pages,
    names: &BTreeSet<String>,
    to: &str,
) -> Result<Vec<(String, String)>> {
    let mut out = Vec::new();
    if names.is_empty() {
        return Ok(out);
    }
    let all = s.repo.renames(to)?;
    let slugs = |(from, to): &(String, String)| Some((pages.slug(from)?, pages.slug(to)?));
    let all: Vec<_> = all.iter().filter_map(slugs).collect();
    for was in names {
        let mut now = was;
        for (from, to) in &all {
            now = if from == now { to } else { now };
        }
        if now != was {
            out.push((now.clone(), was.clone()));
        }
    }
    Ok(out)
}
/// Notes their names in `all` too.
pub fn on_disk(some: Vec<(String, Vec<u8>)>, all: &mut Vec<String>, times: &Times) -> Vec<OnDisk> {
    all.extend(some.iter().map(|f| f.0.clone()));
    some.into_iter()
        .map(|(path, b)| OnDisk {
            times: times.of(&path),
            path,
            bytes: Some(b),
            ..OnDisk::default()
        })
        .collect()
}

impl Source {
    pub fn head(&self, since: Option<&str>, id: &str, saves: Vec<InGit>) -> Head {
        Head {
            source: self.place.source.clone(),
            id: id.into(),
            since: since.map(Into::into),
            at: now(),
            saves,
            ..Head::default()
        }
    }
    pub fn has_pushed(&self, commit: &str) -> Result<bool> {
        let remote = self.remote.lock().unwrap().clone();
        let there = remote.map(|r| self.repo.has_pushed(&r, commit));
        Ok(there.transpose()?.unwrap_or(false))
    }
    /// Asked each time, because somebody may have set it since. An error says why nothing gets there.
    pub fn find_remote(&self) -> std::result::Result<Option<Remote>, String> {
        let found = match &self.place.push {
            Push::Never => return Ok(None),
            Push::Usual => self.repo.upstream(),
            Push::To(name) => self.repo.named(name),
        };
        let found = found.map_err(|e| e.to_string()).and_then(|r| r);
        *self.remote.lock().unwrap() = found.clone().ok();
        found
            .map(Some)
            .map_err(|why| format!("nothing reaches a remote: {why}"))
    }
}

/// Files that Git has got under the names of private pages after saves took those away. A store that is made again reads them after those saves too.
pub fn came_later(s: &Source, r: &Rebuild, head: &str) -> Result<BTreeSet<String>> {
    let all = r.waiting();
    let source = &s.place.source;
    let paths: Vec<String> = (beside::gone(all, source).iter())
        .map(|g| g.path.clone())
        .collect();
    let mut out = BTreeSet::new();
    for (path, there) in paths.iter().zip(s.repo.read_all(head, &paths)?) {
        let Some(there) = there else { continue };
        let names = names(all, source, path);
        let ours = all.values().filter(|w| w.saving.source == *source);
        let mut files = ours.flat_map(|w| &w.saving.save.files);
        let is_ours = files.any(|f| {
            let bytes = f.bytes.as_ref().filter(|_| names.contains(&f.path));
            bytes.is_some_and(|b| b.0 == there)
        });
        let was = match made_from(all, source, &names) {
            // One that is gone can't be compared.
            Some(Base::Commit(c)) if !s.repo.is_part_of(&c, head) => continue,
            Some(Base::Commit(c)) => s.repo.read_all(&c, std::slice::from_ref(path))?.remove(0),
            Some(Base::Bytes(b)) => Some(b.0),
            Some(Base::Nothing) => None,
            None => continue,
        };
        if !is_ours && was.as_ref() != Some(&there) && !r.is_private(source, path, &there)? {
            out.insert(path.clone());
        }
    }
    Ok(out)
}

pub fn start(inner: &Arc<Inner>, name: &str, every: Duration, push: Duration) -> [JoinHandle<()>; 2] {
    let (me, source) = (inner.clone(), name.to_string());
    let commits = std::thread::spawn(move || me.commit_all(&source, every));
    let (me, source) = (inner.clone(), name.to_string());
    let pushes = std::thread::spawn(move || {
        while me.sleep(push) {
            let _ = me.push(&source);
        }
    });
    [commits, pushes]
}

/// What `Inner::sync` did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Synced {
    /// Why the remote's commits aren't here, if so. `None` if nobody asked for them.
    pub pulled: Option<std::result::Result<(), String>>,
    /// The commits the store was at and is at.
    pub before: Option<String>,
    pub after: Option<String>,
    /// How many files of pages are different between them.
    pub added: usize,
    pub changed: usize,
    pub deleted: usize,
}
/// Why the two sides aren't together, if they aren't.
fn not_there(remote: &Remote, done: Pushed) -> std::result::Result<(), String> {
    match done {
        Pushed::Done(_) | Pushed::Nothing => Ok(()),
        Pushed::Waits(why) => Err(why),
        Pushed::Conflict(files) => Err(format!(
            "changed here and in {}, merge them with git: {}",
            remote.name,
            files.join(", ")
        )),
    }
}

impl Inner {
    /// `false` once the brain closes.
    fn sleep(&self, time: Duration) -> bool {
        let news = self.news.lock().unwrap();
        !self
            .wake
            .wait_timeout_while(news, time, |n| !n.closing)
            .unwrap()
            .0
            .closing
    }
    fn commit_all(&self, source: &str, every: Duration) {
        let mut seen = 0;
        loop {
            // What went wrong is in `Now`, and it's tried again.
            let _ = self.round(source);
            let news = self.news.lock().unwrap();
            let (news, _) = self
                .wake
                .wait_timeout_while(news, every, |n| !n.closing && n.saves == seen)
                .unwrap();
            if news.closing {
                return;
            }
            seen = news.saves;
        }
    }

    /// Follows what others have committed, and commits what waits and can go. `true` if something went.
    pub fn round(&self, source: &str) -> Result<bool> {
        let s = &*self.source(source)?;
        let _one = s.one.lock().unwrap();
        self.round_of(s)
    }
    /// Follows what is committed, and commits nothing.
    pub fn read_on(&self, source: &str) -> Result<()> {
        let s = &*self.source(source)?;
        let _one = s.one.lock().unwrap();
        self.catch_up(s).map(drop)
    }
    /// Whoever calls has its `one`.
    pub(crate) fn round_of(&self, s: &Source) -> Result<bool> {
        let done = self.try_round(s);
        s.now.lock().unwrap().trouble = done.as_ref().err().map(ToString::to_string);
        done
    }
    /// Follows Git, and gives the commit the store is at then. Only in a round or while there is none.
    pub(crate) fn catch_up(&self, s: &Source) -> Result<Option<String>> {
        let at = self.followed(&s.place.source)?;
        let head = s.repo.head()?;
        if at.is_some() && head.is_none() {
            return Err(Error::Refused(format!(
                "branch_missing: {} has no branch {} any more. Give it that name again, or open the brain with the new one",
                s.place.root.display(),
                s.place.branch
            )));
        }
        if let Some(head) = head.as_ref().filter(|h| at.as_ref() != Some(h)) {
            if let Some(at) = &at {
                s.knows(at)?;
                self.settle(s, Some(at), &s.kept_out(), &s.repo.saves_since(at, head)?)?;
            }
            self.follow(s, at.as_deref(), head)?;
        }
        *s.older.lock().unwrap() = None;
        self.free(s)?;
        Ok(head)
    }
    fn try_round(&self, s: &Source) -> Result<bool> {
        loop {
            let at = self.catch_up(s)?;
            self.read_unread(s, at.as_deref())?;
            self.free(s)?;
            let folders = s.kept_out();
            let can_go = folders.why_not().map_or_else(|| self.has_its_own(s), |why| Err(Error::Refused(why.into())));
            if let Err(Error::Refused(why)) = can_go {
                let all = self.engine.waiting(&s.place.source).into_values();
                let all = all.filter(|w| w.held.is_none());
                s.now.lock().unwrap().waits = all
                    .map(|w| (w.saving.save.id.clone(), why.clone()))
                    .collect();
                return Ok(false);
            }
            for id in self.stays_after_all(s) {
                self.take_back(s, &id)?;
                self.hold(s, &id, at.as_deref())?;
            }
            self.settle(s, at.as_deref(), &folders, &[])?;
            let ready = self.ready(s, at.as_deref());
            // Somebody saved it in between.
            if ready.iter().flat_map(|save| &save.files).any(|f| folders.keeps(f)) {
                continue;
            }
            let fits = |path: &str, text: &[u8]| {
                self.pages.slug(path).is_none()
                    || self
                        .pages
                        .read(&s.place.source, path, text)
                        .is_ok_and(|t| t.is_none_or(|t| t.skipped.is_empty()))
            };
            let owner = self.engine.store.newest().access.settings.owner.clone();
            s.repo
                .owned_by(if owner.is_empty() { "owner" } else { &owner });
            let Some(pass) = s
                .repo
                .pass(&ready, at.as_deref(), |_| false, fits, self.keep)?
            else {
                continue;
            };
            if let Some(to) = pass.to.as_ref().filter(|to| Some(*to) != at.as_ref()) {
                self.follow(s, at.as_deref(), to)?;
            }
            let mut waits = self.hides(s, pass.to.as_deref().or(at.as_deref()))?;
            // The newest first: what it changed of an older one's lines is taken back before that one's are looked for.
            for h in pass.held.iter().rev().filter(|h| !h.for_now) {
                self.take_back(s, &h.id)?;
            }
            for h in pass.held {
                if h.for_now {
                    waits.insert(h.id, format!("{}: {}", h.path, h.why));
                } else {
                    self.still_forgets(s, &h.id, pass.to.as_deref())?;
                    self.hold(s, &h.id, pass.to.as_deref())?;
                }
            }
            s.now.lock().unwrap().waits = waits;
            return Ok(!pass.done.is_empty());
        }
    }

    /// Before 0.60.897.0, a save that came with a copied brain still waited after Git had it. Committed once more, it would undo what was saved since. So it
    /// ends here, and its pages are as Git has them. And what goes to no folder of Git by now stays here. `landed`: those that Git has, although the store
    /// hasn't read that yet.
    fn settle(&self, s: &Source, at: Option<&str>, folders: &crate::folders::Folders, landed: &[InGit]) -> Result<()> {
        let source = &s.place.source;
        if let Some(at) = at {
            let copied = self.engine.look(|all| {
                let all = all.values().filter(|w| w.held.is_none() && w.saving.source == *source);
                let all = all.map(|w| &w.saving.save).filter(|save| save.id.starts_with(COPIED));
                all.map(|save| (save.id.clone(), save.files.iter().flat_map(|f| std::iter::once(&f.path).chain(&f.from)).cloned().collect())).collect::<Vec<(String, Vec<String>)>>()
            });
            for (id, paths) in copied {
                if self.engine.store.snapshot()?.unchecked().has_commit(&id)? {
                    self.engine.has_landed(&self.as_in_git(s, at, &paths)?, &id)?;
                }
            }
        }
        self.keep_out(s, folders, landed)
    }

    /// Saves that stay out of Git, and it has one of their pages with a text that they weren't made from. Nobody reads that one here, so somebody has to
    /// hear of it.
    fn hides(&self, s: &Source, at: Option<&str>) -> Result<BTreeMap<String, String>> {
        let source = &s.place.source;
        let Some(at) = at.filter(|_| !self.for_private().contains(source)) else {
            return Ok(BTreeMap::new());
        };
        let (numbers, all) = self.engine.look(|all| {
            let private = beside::private(all, source);
            let what = (at.to_string(), private.clone());
            if s.hides.lock().unwrap().0 == what {
                return (what, Vec::new());
            }
            let ours = private.iter().filter_map(|n| all.get(n));
            // A brain can have thousands of private pages, and most have one save. Only the others are worth a look at all that waits.
            let mut saves: HashMap<&String, usize> = HashMap::new();
            let not_held = all.values().filter(|w| w.held.is_none());
            for path in not_held
                .filter(|w| w.saving.source == *source)
                .flat_map(|w| beside::paths(&w.saving))
            {
                *saves.entry(path).or_default() += 1;
            }
            let of = |w: &beside::Waiting, f: &File| {
                let is_alone = f.from.is_none() && saves.get(&f.path) == Some(&1);
                let (names, base) = if is_alone {
                    (vec![f.path.clone()], Some(f.base.clone()))
                } else {
                    let names = names(all, source, &f.path);
                    let base = made_from(all, source, &names);
                    (names, base)
                };
                (w.saving.save.id.clone(), names, base)
            };
            let of = &of;
            let all = ours.flat_map(|w| w.saving.save.files.iter().map(move |f| of(w, f)));
            (what, all.collect())
        });
        let mut seen = s.hides.lock().unwrap();
        if seen.0 != numbers {
            let mut hides = BTreeMap::new();
            // Together, because each time starts a program.
            let paths: Vec<String> = all.iter().flat_map(|a| a.1.clone()).collect();
            let mut in_git = s.repo.read_all(at, &paths)?.into_iter();
            for (id, names, base) in all {
                for (path, there) in names.iter().zip(in_git.by_ref()) {
                    let made_from = match &base {
                        // One that is gone can't be compared.
                        Some(Base::Commit(c)) if !s.repo.is_part_of(c, at) => continue,
                        Some(b) => self.read(s, b, path)?,
                        None => None,
                    };
                    if there.is_some() && there != made_from {
                        let why = format!(
                            "{path}: Git has another text of that name, and what this save says is what is read here"
                        );
                        hides.insert(id.clone(), why);
                    }
                }
            }
            *seen = (numbers, hides);
        }
        Ok(seen.1.clone())
    }

    /// Files that become pages now, because the one that had their name is gone.
    fn read_unread(&self, s: &Source, at: Option<&str>) -> Result<()> {
        let source = &s.place.source;
        let v = self.engine.store.snapshot()?;
        let r = v.unchecked();
        let mut paths = r.can_be_read_now(source)?;
        let gone = self.engine.look(|all| beside::gone(all, source));
        let gone = gone.iter().map(|g| g.path.clone()).collect();
        // Once for each commit, because each time starts a program.
        let now = (at.unwrap_or_default().to_string(), gone);
        let was = s.deleted.lock().unwrap().clone();
        if was.0.is_empty() {
            // A newer program can read what the one before couldn't.
            let all = r.unread(source)?.into_iter();
            paths.extend(all.filter(|u| u.why.contains("its fields")).map(|u| u.path));
        }
        if was != now {
            for path in &now.1 {
                if let Some(slug) = self.pages.slug(path)
                    && r.page_at(source, &slug)?.is_none()
                {
                    let there = self.of_others(s, at, path)?.into_iter().map(|f| f.0);
                    paths.extend(there.filter(|p| p == path));
                }
            }
        }
        self.read_now(s, at, &paths)?;
        *s.deleted.lock().unwrap() = now;
        Ok(())
    }
    pub(crate) fn read_now(&self, s: &Source, at: Option<&str>, paths: &[String]) -> Result<()> {
        let Some(at) = at.filter(|_| !paths.is_empty()) else {
            return Ok(());
        };
        self.engine.read_files(&self.as_in_git(s, at, paths)?)
    }
    fn as_in_git(&self, s: &Source, at: &str, paths: &[String]) -> Result<Head> {
        let paths: BTreeSet<&String> = paths.iter().collect();
        let paths: Vec<String> = paths.into_iter().cloned().collect();
        let mut h = s.head(None, at, Vec::new());
        for (path, bytes) in paths.iter().zip(s.repo.read_all(at, &paths)?) {
            h.files.push(OnDisk {
                bytes,
                ..gone(path)
            });
        }
        Ok(h)
    }

    /// Git has another page by now where a private save took one away. That one counts from now on, also if somebody changes it here. If the private one said
    /// something that is nowhere else, that is kept for somebody to look at.
    pub(crate) fn free(&self, s: &Source) -> Result<()> {
        let source = &s.place.source;
        // There, that save goes to Git too, and both are there to be settled.
        if self.for_private().contains(source) {
            return Ok(());
        }
        for g in &*self.engine.look(|all| beside::gone(all, source)) {
            let v = self.engine.store.snapshot()?;
            let page = (self.pages.slug(&g.path))
                .map(|slug| v.unchecked().page_from(source, &slug, &g.path));
            let page = page.transpose()?.flatten();
            if page.is_none_or(|p| p.1.is_private()) {
                continue;
            }
            let has_text = g.said.is_some();
            let file = g.said.clone().map(|said| File {
                path: g.path.clone(),
                bytes: Some(said),
                base: Base::Nothing,
                from: None,
            });
            let whose = [&source[..], &g.path, &g.by].join("\0");
            let save = Save {
                id: format!("undone-{}", &hash(whose.as_bytes())[..32]),
                files: file.into_iter().collect(),
                who: itself(),
                with: String::new(),
                why: format!(
                    "{} was private and was deleted, and Git has another page of that name now. This is what it said",
                    g.path
                ),
                at: seconds(),
                settles: Vec::new(),
                asked: String::new(),
            };
            self.keep(Saving {
                undone: has_text,
                private: if has_text {
                    vec![g.path.clone()]
                } else {
                    Vec::new()
                },
                frees: vec![(g.path.clone(), g.by.clone())],
                ..Saving::new(source, save)
            })?;
        }
        Ok(())
    }

    /// Saves that take a page away whose new source has another one of that name in Git. So the page is back where it was, until somebody settles both.
    fn stays_after_all(&self, s: &Source) -> Vec<String> {
        self.engine.look(|all| {
            let held = all.values().filter(|w| w.held.is_some());
            let held: BTreeSet<&String> = held.map(|w| &w.saving.save.id).collect();
            let ours = all.values().filter(|w| {
                let is_ours = w.saving.source == s.place.source && w.held.is_none();
                is_ours && held.contains(&w.saving.after)
            });
            ours.map(|w| w.saving.save.id.clone()).collect()
        })
    }

    /// The saves that go to Git now, in their order.
    fn ready(&self, s: &Source, at: Option<&str>) -> Vec<Save> {
        let go = self.for_private();
        self.engine.look(|all| {
            let out = beside::kept_out(all, &s.place.source, &go);
            let ours = all.iter().filter(|(n, w)| {
                let goes = w.saving.source == s.place.source && w.held.is_none();
                goes && !out.contains(n) && !beside::goes_later(all, &w.saving, &go)
            });
            ours.map(|(_, w)| {
                let mut save = w.saving.save.clone();
                for f in save
                    .files
                    .iter_mut()
                    .filter(|f| w.saving.purges.contains(&f.path))
                {
                    // It goes, whatever it says by now.
                    f.base = at.map_or(Base::Nothing, |c| Base::Commit(c.into()));
                }
                save
            })
            .collect()
        })
    }

    /// The store goes from one commit to another, and looks at each edit of others by itself.
    fn follow(&self, s: &Source, at: Option<&str>, to: &str) -> Result<()> {
        let Some(at) = at else {
            return self.follow_one(s, None, to, By::Others);
        };
        let mut at = at.to_string();
        if let Some(base) = s.repo.left_unseen(&at, to)? {
            self.keep_unseen(s, &at, to, &base)?;
            return self.follow_one(s, Some(&at), to, By::Revert);
        }
        for (to, by) in s.repo.runs(&at, to)? {
            self.follow_one(s, Some(&at), &to, by)?;
            at = to;
        }
        Ok(())
    }

    /// Whoever had a page open from before a save and saves it in his editor puts back what the save had changed. Git has his text then, and that
    /// counts. The save is kept for somebody to look at.
    fn keep_undone(&self, s: &Source, at: &str, to: &str, files: &[OnDisk]) -> Result<()> {
        let source = &s.place.source;
        for f in files {
            let (Some(new), Some(was)) = (&f.bytes, &f.was) else {
                continue;
            };
            let mut ids = self
                .engine
                .store
                .snapshot()?
                .unchecked()
                .before(source, &f.path)?;
            if ids.is_empty() {
                continue;
            }
            ids.insert(0, was.clone());
            let mut texts = s.repo.blobs(&ids)?.into_iter();
            let Some(saved) = texts.next().flatten() else {
                continue;
            };
            if self.was_purged(source, &f.path, &saved)? {
                continue;
            }
            let mut nearest = (lines_apart(&saved, new), None);
            for old in texts.flatten() {
                let far = lines_apart(&old, new);
                if far < nearest.0 {
                    nearest = (far, Some(old));
                }
            }
            let Some(old) = nearest.1 else { continue };
            let file = File {
                path: f.path.clone(),
                bytes: Some(Bytes(saved)),
                base: Base::Bytes(Bytes(old)),
                from: None,
            };
            let save = Save {
                id: moved_id("undone", at, to, &[source, &f.path]),
                files: vec![file],
                who: itself(),
                with: String::new(),
                why: format!(
                    "{} was put back to what it said before a save, in {to}. This is what it said before that, in {at}",
                    f.path
                ),
                at: seconds(),
                settles: Vec::new(),
                asked: String::new(),
            };
            self.keep(Saving {
                undone: true,
                ..Saving::new(source, save)
            })?;
        }
        Ok(())
    }

    /// Under the first number that is free, because the branch can go the same way twice. A copy that waits already and says the same is enough, for
    /// example from before a crash.
    pub(crate) fn keep(&self, mut it: Saving) -> Result<()> {
        let first = it.save.id.clone();
        for n in 2.. {
            // It answers to what was asked also without the files that a purge or a later save took out of it.
            let is_it = |w: &beside::Waiting| {
                let s = &w.saving;
                w.held == it.undone.then_some(Held::Undone)
                    && (&s.source, s.undone, &s.purges) == (&it.source, it.undone, &it.purges)
                    && (&s.save.id, &s.save.files) == (&it.save.id, &it.save.files)
            };
            if self.engine.look(|all| all.values().any(is_it)) {
                return Ok(());
            }
            if self.known(&it.save.id)?.is_none() {
                break;
            }
            it.save.id = format!("{first}-{n}");
        }
        let id = it.save.id.clone();
        self.engine.commit(&Change::Save(it), Some(&id)).map(|_| ())
    }

    /// Nobody meant to take these saves out of the branch. Git's version counts, and what they said is kept for somebody to look at. A purge is done again.
    fn keep_unseen(&self, s: &Source, at: &str, to: &str, base: &str) -> Result<()> {
        let source = &s.place.source;
        let paths = s.repo.changed(Some(base), at)?.files.into_iter();
        let paths: Vec<String> = paths.map(|f| f.0).collect();
        let [was, saved, now] = [base, at, to].map(|c| s.repo.read_all(c, &paths));
        let (mut files, mut purges) = (Vec::new(), Vec::new());
        for (((path, was), saved), now) in paths.into_iter().zip(was?).zip(saved?).zip(now?) {
            if now == saved || was == saved {
                continue;
            }
            let purged = |t: &Option<Vec<u8>>| match t {
                Some(t) => self.was_purged(source, &path, t),
                None => Ok(false),
            };
            if purged(&saved)? {
                continue;
            }
            let is_purge = saved.is_none() && purged(&now)?;
            let file = File {
                bytes: saved.map(Bytes),
                base: was.map_or(Base::Nothing, |b| Base::Bytes(Bytes(b))),
                from: None,
                path: path.clone(),
            };
            if is_purge {
                purges.push(File {
                    base: Base::Commit(to.into()),
                    ..file
                });
            } else {
                files.push(file);
            }
        }
        for (files, what) in [(purges, "purge"), (files, "undone")] {
            if files.is_empty() {
                continue;
            }
            let is_purge = what == "purge";
            let save = Save {
                id: moved_id(what, at, to, &[source]),
                who: itself(),
                with: String::new(),
                why: if is_purge {
                    format!("{at} was taken out of the branch by a Git command that hadn't seen it")
                } else {
                    format!(
                        "a Git command that hadn't seen {at} took it out of the branch. This is what it said"
                    )
                },
                at: seconds(),
                settles: Vec::new(),
                asked: String::new(),
                files,
            };
            let all = save.files.iter().map(|f| f.path.clone()).collect();
            self.keep(Saving {
                undone: !is_purge,
                purges: if is_purge { all } else { Vec::new() },
                ..Saving::new(source, save)
            })?;
        }
        Ok(())
    }

    fn follow_one(&self, s: &Source, at: Option<&str>, to: &str, by: By) -> Result<()> {
        let mut changed = s.repo.changed(at, to)?;
        let since = at.filter(|_| !changed.anew);
        let mut h = s.head(since, to, std::mem::take(&mut changed.saves));
        self.engine
            .look(|all| beside::keep_what_can_land(all, &h.source, &mut h.saves));
        h.odd = std::mem::take(&mut changed.odd);
        let source = &s.place.source;
        let folders = s.kept_out();
        // A page that somebody took out of Git there stays, and so does one with a newer text here. So it has to be clear which folders they are.
        let is_clear = |mut gone: Box<dyn Iterator<Item = &String> + '_>| {
            let Some(why) = folders.why_not() else { return Ok(()) };
            let newer: BTreeSet<String> = self.engine.look(|all| {
                let all = all.values().filter(|w| w.held.is_none() && w.saving.source == *source && h.saves.iter().all(|i| i.id != w.saving.save.id));
                all.flat_map(|w| w.saving.save.files.iter().map(|f| f.path.clone())).collect()
            });
            let stays = |path: &String| self.pages.slug(path).is_some() && (by != By::Gbrain || newer.contains(path));
            if gone.any(stays) { Err(Error::Refused(why.into())) } else { Ok(()) }
        };
        if changed.anew {
            if let Some(at) = at {
                let went: BTreeSet<&String> = changed.moved.iter().map(|m| &m.0).collect();
                let gone = s.repo.names_between(Some(at), to)?.into_iter();
                let gone: Vec<String> = gone.filter(|(_, was, is)| *was && !is).map(|n| n.0).collect();
                is_clear(Box::new(gone.iter()))?;
                self.keep_untracked(s, &folders, at, to, gone.into_iter().filter(|path| !went.contains(path)))?;
            }
            let slugs = |(from, to): &(String, String)| {
                Some((self.pages.slug(from)?, self.pages.slug(to)?)).filter(|(a, b)| a != b)
            };
            let moved: Vec<_> = changed.moved.iter().filter_map(slugs).collect();
            if !moved.is_empty() {
                self.engine.will_be_called(source, &moved)?;
            }
            let times = s.repo.times(None, to)?;
            let odd = s.repo.each_file(to, |some| {
                h.files = on_disk(some, &mut h.all, &times);
                self.engine.read_files(&h)
            })?;
            h.odd = odd.into_iter().map(|p| (p, true)).collect();
            h.files.clear();
            return self.engine.follow_head(&h).map(|_| ());
        }
        is_clear(Box::new(changed.files.iter().filter(|f| f.1.is_none()).map(|f| &f.0)))?;
        let saved = self.engine.look(|all| files_in(all, &h.saves));
        let opened = self.engine.look(|all| {
            let mut left = all.clone();
            let landed: HashSet<&String> = h.saves.iter().map(|i| &i.id).collect();
            left.retain(|_, w| !landed.contains(&w.saving.save.id));
            beside::opens(&left, source)
        });
        let Moved { private, facts } = self.look_for_moved(s, &mut changed, &saved, &opened)?;
        if !facts.is_empty() {
            self.engine.text_went(source, &facts)?;
        }
        self.keep_out(s, &folders, &h.saves)?;
        let apart = self.stay_where_saved(s, &changed.moved);
        let went: BTreeSet<String> = changed.moved.iter().map(|m| m.0.clone()).collect();
        let from: BTreeMap<String, String> = changed
            .moved
            .into_iter()
            .map(|(from, to)| (to, from))
            .collect();
        let times = s.repo.times(since, to)?;
        for (path, bytes) in changed.files {
            h.files.push(OnDisk {
                times: times.of(&path),
                from: from.get(&path).cloned(),
                was: changed.was.remove(&path),
                was_private: private.contains(&path),
                is_apart: apart.contains(&path),
                path,
                bytes,
            });
        }
        // First, so that it's there whenever the store is at this commit.
        if let Some(at) = since.filter(|_| by == By::Others) {
            self.keep_undone(s, at, to, &h.files)?;
        }
        if let Some(at) = since.filter(|_| by != By::Gbrain) {
            let gone = h.files.iter().filter(|f| f.bytes.is_none() && !went.contains(&f.path));
            self.keep_untracked(s, &folders, at, to, gone.map(|f| f.path.clone()))?;
        }
        let mut more: BTreeSet<String> = saved.into_keys().collect();
        // Another file can have the name of one that is gone.
        let gone: BTreeSet<String> = h
            .files
            .iter()
            .filter(|f| f.bytes.is_none())
            .filter_map(|f| self.pages.slug(&f.path))
            .collect();
        for u in self
            .engine
            .store
            .snapshot()?
            .unchecked()
            .unread(&s.place.source)?
        {
            if gone.contains(&u.slug) {
                more.insert(u.path);
            }
        }
        for f in &h.files {
            more.remove(&f.path);
        }
        let more: Vec<String> = more.into_iter().collect();
        for (path, bytes) in more.iter().zip(s.repo.read_all(to, &more)?) {
            h.files.push(OnDisk {
                path: path.clone(),
                bytes,
                ..OnDisk::default()
            });
        }
        self.engine.follow_head(&h)?;
        // One from another copy can say a name from before this brain was made.
        if h.files.iter().any(|f| f.path.starts_with(FOLDER)) {
            let v = self.engine.store.snapshot()?;
            let nobody = v.unchecked().withdrawn_from_nobody(source)?;
            let names = names_since(s, &*self.pages, &nobody, to)?;
            if !names.is_empty() {
                self.engine.were_called(source, &names)?;
            }
        }
        Ok(())
    }
    /// A file is gone whose page is private or was purged, and a new one has at least half of its lines: somebody moved it and changed it, and that opens
    /// nothing. The same if it took the place of another file, or another one took its place, as long as most of that file is from it. And the same for
    /// a page with facts, because only the store may know that one is private or withdrawn. `saved`: the files of saves. As long as nobody has changed them since,
    /// they say what they are. `opened`: those that a save has opened, and Git has them as they were.
    fn look_for_moved(
        &self,
        s: &Source,
        changed: &mut Changed,
        saved: &BTreeMap<String, Option<Bytes>>,
        opened: &BTreeSet<String>,
    ) -> Result<Moved> {
        let source = &s.place.source;
        let from: BTreeMap<&String, &String> = changed.moved.iter().map(|(a, b)| (a, b)).collect();
        let to: BTreeSet<&String> = from.values().copied().collect();
        let v = self.engine.store.snapshot()?;
        let is_private = |p: &String| match self.pages.slug(p) {
            _ if opened.contains(p) => Ok(true),
            Some(slug) => v.unchecked().is_private_name(source, &slug),
            None => Ok(false),
        };
        let is_saved = |p: &String, b: &Option<Vec<u8>>| {
            let as_saved = saved.get(p).map(|s| s.as_ref().map(|s| &s.0));
            as_saved.is_some_and(|s| s == b.as_ref())
        };
        let slugs = changed.files.iter().filter(|(p, b)| !is_saved(p, b));
        let slugs = slugs.filter_map(|(p, _)| self.pages.slug(p)).collect();
        let with_facts = v.unchecked().have_facts(source, &slugs)?;
        let has_others = (changed.files.iter()).any(|(p, b)| b.is_some() && !to.contains(p));
        // What it says by now, if it's still there.
        let mut left = Vec::new();
        for (p, b) in &changed.files {
            let id = changed.was.get(from.get(p).copied().unwrap_or(p));
            let (Some(slug), Some(id)) = (self.pages.slug(p), id) else {
                continue;
            };
            let is_gone = b.is_none() && (from.contains_key(p) || has_others);
            let is_other = b.is_some() && !to.contains(p) && !is_saved(p, b);
            if is_gone || is_other && (with_facts.contains(&slug) || is_private(p)?) {
                left.push((p, slug, id.clone(), b));
            }
        }
        if left.is_empty() {
            return Ok(Moved::default());
        }
        let ids: Vec<String> = left.iter().map(|g| g.2.clone()).collect();
        let (mut out, mut looks) = (Moved::default(), Vec::new());
        for ((path, slug, _, now), was) in left.iter().zip(s.repo.blobs(&ids)?) {
            let was = was.unwrap_or_default();
            let text = self.pages.read(source, path, &was);
            // Nobody can tell what one says that can't be read.
            let is_marked =
                |t: &Option<Text>| (t.as_ref()).is_some_and(|t| t.content.page.is_private());
            let says = opened.contains(*path) || text.as_ref().map_or(true, is_marked);
            let text = text.ok().flatten().unwrap_or_default();
            let has_facts = !text.content.facts.is_empty()
                || !text.private.is_empty()
                || with_facts.contains(slug);
            let went = has_facts.then(|| Went {
                from: slug.clone(),
                to: String::new(),
                private: text.private,
            });
            if let Some(to) = from.get(path) {
                out.private.extend(says.then(|| (*to).clone()));
                out.facts.extend(went.and_then(|w| self.went_to(w, to)));
                continue;
            }
            let goes = says
                || v.unchecked().is_private_name(source, slug)?
                || self.was_purged(source, path, &was)?;
            if !goes && went.is_none() {
                continue;
            }
            let stayed = now.as_ref().map_or(BTreeSet::new(), |b| lines(b));
            let all = lines(&was);
            if all.intersection(&stayed).count() * 2 < all.len().max(1) {
                looks.push((*path, now.is_none(), says, goes, was, went));
            }
        }
        if looks.is_empty() {
            return Ok(out);
        }
        let (mut others, mut ids) = (Vec::new(), Vec::new());
        for (p, b) in changed.files.iter().filter(|(p, _)| !to.contains(p)) {
            let (Some(now), was) = (b, changed.was.get(p)) else {
                continue;
            };
            if was.is_none() || !is_saved(p, b) && !is_private(p)? {
                others.push((p, lines(now), was.map(|_| ids.len())));
                ids.extend(was.cloned());
            }
        }
        let before = s.repo.blobs(&ids)?;
        let before: Vec<_> = before.into_iter().map(Option::unwrap_or_default).collect();
        let before: Vec<_> = before.iter().map(|b| lines(b)).collect();
        let mut moved = Vec::new();
        for (path, is_gone, says, goes, was, went) in looks {
            let was = lines(&was);
            let same = others.iter().filter_map(|(p, now, old)| {
                let old = old.map(|n| &before[n]);
                let more = |l: &&&[u8]| old.is_none_or(|o| !o.contains(**l));
                let needs = was.iter().filter(more).count();
                let has = was.iter().filter(|l| now.contains(*l)).filter(more).count();
                let is_it = has > 0 && has * 2 >= needs;
                let is_most =
                    is_gone && old.is_none() || was.intersection(now).count() * 2 >= now.len();
                (is_it && is_most).then_some((has, *p, old.is_none()))
            });
            if let Some((_, to, is_new)) = same.max() {
                let goes = goes || is_gone && is_new;
                moved.extend(goes.then(|| (path.clone(), to.clone())));
                out.facts.extend(went.and_then(|w| self.went_to(w, to)));
                out.private.extend(says.then(|| to.clone()));
            }
        }
        changed.moved.extend(moved);
        Ok(out)
    }

    fn went_to(&self, w: Went, to: &str) -> Option<Went> {
        let to = self.pages.slug(to)?;
        Some(Went { to, ..w })
    }

    /// A save that waits to be merged can have a half that stays here. What that one changed is taken back too, so that a fact and the one in its place
    /// aren't both there, or both gone. The half keeps what it says. A page that says something else there by now stays as it is, and what was forgotten
    /// stays forgotten.
    fn take_back(&self, s: &Source, id: &str) -> Result<()> {
        let source = &s.place.source;
        let half = self.engine.look(|all| {
            let of = |id: &str| all.values().find(|w| w.saving.save.id == id && w.saving.source == *source).map(|w| w.saving.clone());
            of(id).zip(of(&format!("{id}:private")))
        });
        let Some((it, half)) = half else { return Ok(()) };
        let mut all = it.save.files.iter().chain(&half.save.files);
        if all.any(|f| f.path.starts_with(FOLDER) || f.from.is_some()) {
            return Ok(());
        }
        let _locks = self.lock(files_of(source, &half.save));
        let (mut files, mut private) = (Vec::new(), Vec::new());
        for f in &half.save.files {
            let now = self.newest(s, &f.path)?;
            let (Some(new), Some(text)) = (&f.bytes, now.bytes) else { continue };
            // A commit can be gone from Git since. Then nobody knows what was there.
            let was = self.read(s, &f.base, &f.path).ok().flatten();
            if was.is_none() && f.base != Base::Nothing {
                continue;
            }
            let bytes = if text == new.0 {
                was
            } else {
                let Some(b) = without_change(&text, &was.unwrap_or_default(), &new.0) else { continue };
                Some(b)
            };
            if bytes.as_ref().is_some_and(|b| matches!(self.pages.says_private(b), Ok(Some(true)))) {
                private.push(f.path.clone());
            }
            files.push(File { path: f.path.clone(), bytes: bytes.map(Bytes), base: now.base, from: None });
        }
        if files.is_empty() {
            return Ok(());
        }
        let save = Save {
            id: format!("{id}:back"),
            who: itself(),
            with: String::new(),
            why: "Git has other words where this save changed another page, so it waits to be merged. Until then this page is as it was".into(),
            at: seconds(),
            settles: Vec::new(),
            asked: String::new(),
            files,
        };
        let beside = save.files.iter().map(|f| f.path.clone()).collect();
        self.keep(Saving { private, beside, ..Saving::new(source, save) })
    }

    /// A forget can have to wait because somebody changed something else beside that fact. If Git still has every line that it took away as it was, its
    /// withdrawal goes to Git by itself, and the fact stays forgotten while the page waits. Whoever changed the fact itself may have meant to keep it.
    fn still_forgets(&self, s: &Source, id: &str, at: Option<&str>) -> Result<()> {
        let source = &s.place.source;
        let find = |w: &&beside::Waiting| w.saving.save.id == id && w.saving.source == *source;
        let Some((it, private)) = self.engine.look(|all| all.values().find(find).map(|w| (w.saving.save.clone(), w.saving.private.clone()))) else { return Ok(()) };
        let (files, pages): (Vec<File>, Vec<File>) = it.files.iter().cloned().partition(|f| f.path.starts_with(FOLDER));
        let (Some(at), false, false) = (at, files.is_empty(), pages.is_empty()) else { return Ok(()) };
        for f in &pages {
            let Some(was) = self.read(s, &f.base, &f.path).ok().flatten() else { return Ok(()) };
            let there = s.repo.read_all(at, std::slice::from_ref(&f.path))?.remove(0).unwrap_or_default();
            let (new, there) = (lines(f.bytes.as_ref().map_or(&[], |b| &b.0)), lines(&there));
            if lines(&was).difference(&new).any(|l| !there.contains(l)) {
                return Ok(());
            }
        }
        let save = Save { id: format!("{id}:forgotten"), settles: Vec::new(), files, ..it };
        let private = private.into_iter().filter(|p| save.files.iter().any(|f| f.path == *p)).collect();
        self.keep(Saving { private, ..Saving::new(source, save) })
    }

    /// Git's version of its files counts, until somebody has merged the two.
    fn hold(&self, s: &Source, id: &str, at: Option<&str>) -> Result<()> {
        let Some(files) = self.engine.look(|all| {
            let w = all.values().find(|w| w.saving.save.id == id)?;
            Some(w.saving.save.files.clone())
        }) else {
            return Ok(());
        };
        let there = |path: &String| -> Result<OnDisk> {
            let bytes = at
                .map(|at| s.repo.read_all(at, std::slice::from_ref(path)))
                .transpose()?;
            Ok(OnDisk {
                bytes: bytes.and_then(|mut b| b.remove(0)),
                ..gone(path)
            })
        };
        let mut now = Vec::new();
        for f in files {
            now.push(there(&f.path)?);
            if let Some(from) = &f.from {
                // The save had moved its page.
                now.push(OnDisk {
                    from: Some(f.path),
                    ..there(from)?
                });
            }
        }
        self.engine
            .hold(&s.place.source, id, &now, &crate::work::now())
    }

    /// The store is at the branch's newest commit once this returns. `pull` takes in what the remote has first, and sends the source's own commits only if
    /// its place says so. Without a remote there is nothing to pull, and it's no trouble.
    pub fn sync(&self, source: &str, pull: bool) -> Result<Synced> {
        let s = &*self.source(source)?;
        let before = self.followed(source)?;
        if pull {
            // What waits goes along.
            self.round(source)?;
        }
        let pulled = match pull && !s.repo.remotes()?.is_empty() {
            true if s.place.push == Push::Never => Some(match s.repo.upstream()? {
                Ok(remote) => {
                    let _away = s.away.lock().unwrap();
                    let done = s.repo.pull(&remote).map_err(|e| e.to_string());
                    done.and_then(|p| not_there(&remote, p))
                }
                Err(why) => Err(why),
            }),
            true => {
                self.push(source)?;
                Some(s.now.lock().unwrap().push.clone().map_or(Ok(()), Err))
            }
            false => None,
        };
        self.round(source)?;
        let after = self.followed(source)?;
        let mut done = Synced { pulled, added: 0, changed: 0, deleted: 0, before, after };
        if let Some(to) = done.after.as_ref().filter(|to| done.before.as_ref() != Some(to)) {
            for (path, was, is) in s.repo.names_between(done.before.as_deref(), to)? {
                if self.pages.slug(&path).is_some() {
                    match (was, is) {
                        (false, _) => done.added += 1,
                        (_, true) => done.changed += 1,
                        _ => done.deleted += 1,
                    }
                }
            }
        }
        Ok(done)
    }

    /// Sends the source's commits to its remote, and takes in the ones there.
    pub fn push(&self, source: &str) -> Result<()> {
        let s = &*self.source(source)?;
        let _away = s.away.lock().unwrap();
        // Not held while it's pushed: that takes long, and a hook can ask for a new source.
        let all = self.sources.read().unwrap().clone();
        let mut why = match s.find_remote() {
            Ok(None) => None,
            Err(why) => Some(why),
            Ok(Some(remote)) => match self.pushed_alike(&all, s) {
                Ok(()) => match s.repo.push(&remote) {
                    Ok(done) => not_there(&remote, done).err(),
                    Err(e) => Some(e.to_string()),
                },
                Err(e) => Some(e.to_string()),
            },
        };
        if let Err(e) = s.repo.tidy() {
            why.get_or_insert(e.to_string());
        }
        s.now.lock().unwrap().push = why;
        Ok(())
    }
}
