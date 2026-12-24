//! What goes on by itself: saves go to Git, the store follows Git, and Git is pushed.

use crate::{Inner, Push, Source, gone, itself};
use gbrain_git::{Base, By, Bytes, File, InGit, Pushed, Remote, Save, hash};
use gbrain_records::beside;
use gbrain_records::date_and_time;
use gbrain_records::files::{Head, OnDisk};
use gbrain_records::rows::{Change, Saving};
use gbrain_records::store::{Error, Result};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime};

fn seconds() -> u64 {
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
/// Notes their names in `all` too.
pub fn on_disk(some: Vec<(String, Vec<u8>)>, all: &mut Vec<String>) -> Vec<OnDisk> {
    all.extend(some.iter().map(|f| f.0.clone()));
    some.into_iter()
        .map(|(path, b)| OnDisk {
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

pub fn start(inner: &Arc<Inner>, every: Duration, push: Duration) -> Vec<JoinHandle<()>> {
    let mut threads = Vec::new();
    for name in inner.sources.keys() {
        let (me, source) = (inner.clone(), name.clone());
        threads.push(std::thread::spawn(move || me.commit_all(&source, every)));
        let (me, source) = (inner.clone(), name.clone());
        threads.push(std::thread::spawn(move || {
            while me.sleep(push) {
                let _ = me.push(&source);
            }
        }));
    }
    threads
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
        let s = self.source(source)?;
        let _one = s.one.lock().unwrap();
        let done = self.try_round(s);
        s.now.lock().unwrap().trouble = done.as_ref().err().map(ToString::to_string);
        done
    }
    /// Follows Git, and gives the commit the store is at then. Only in a round or while there is none.
    pub(crate) fn catch_up(&self, s: &Source) -> Result<Option<String>> {
        let at = self.followed(&s.place.source)?;
        let head = s.repo.head()?;
        if let Some(head) = head.as_ref().filter(|h| at.as_ref() != Some(h)) {
            self.follow(s, at.as_deref(), head)?;
        }
        Ok(head.or(at))
    }
    fn try_round(&self, s: &Source) -> Result<bool> {
        loop {
            let at = self.catch_up(s)?;
            self.read_unread(s, at.as_deref())?;
            if let Err(Error::Refused(why)) = self.has_its_own(s) {
                let all = self.engine.waiting(&s.place.source).into_values();
                let all = all.filter(|w| w.held.is_none());
                s.now.lock().unwrap().waits = all
                    .map(|w| (w.saving.save.id.clone(), why.clone()))
                    .collect();
                return Ok(false);
            }
            for id in self.stays_after_all(s) {
                self.hold(s, &id, at.as_deref())?;
            }
            let ready = self.ready(s, at.as_deref());
            let fits = |path: &str, text: &[u8]| {
                self.pages.slug(path).is_none()
                    || self
                        .pages
                        .read(&s.place.source, path, text)
                        .is_ok_and(|t| t.is_none_or(|t| t.skipped.is_empty()))
            };
            let Some(pass) = s
                .repo
                .pass(&ready, at.as_deref(), |_| false, fits, self.keep)?
            else {
                continue;
            };
            if let Some(to) = pass.to.as_ref().filter(|to| Some(*to) != at.as_ref()) {
                self.follow(s, at.as_deref(), to)?;
            }
            let mut waits = BTreeMap::new();
            for h in pass.held {
                if h.for_now {
                    waits.insert(h.id, format!("{}: {}", h.path, h.why));
                } else {
                    self.hold(s, &h.id, pass.to.as_deref())?;
                }
            }
            s.now.lock().unwrap().waits = waits;
            return Ok(!pass.done.is_empty());
        }
    }

    /// Files that become pages now, because the one that had their name is gone.
    fn read_unread(&self, s: &Source, at: Option<&str>) -> Result<()> {
        let v = self.engine.store.snapshot()?;
        let paths = v.unchecked().can_be_read_now(&s.place.source)?;
        let Some(at) = at.filter(|_| !paths.is_empty()) else {
            return Ok(());
        };
        let mut h = s.head(None, at, Vec::new());
        for (path, bytes) in paths.iter().zip(s.repo.read_all(at, &paths)?) {
            h.files.push(OnDisk {
                bytes,
                ..gone(path)
            });
        }
        self.engine.read_files(&h)
    }

    /// Saves that take a page away whose new source has another one of that name in Git. So the page is back where it was, until somebody settles both.
    fn stays_after_all(&self, s: &Source) -> Vec<String> {
        self.engine.look(|all| {
            let is_held = |id: &String| {
                let mut all = all.values();
                all.any(|w| w.held.is_some() && w.saving.save.id == *id)
            };
            let ours = all.values().filter(|w| {
                w.saving.source == s.place.source && w.held.is_none() && is_held(&w.saving.after)
            });
            ours.map(|w| w.saving.save.id.clone()).collect()
        })
    }

    /// The saves that go to Git now, in their order.
    fn ready(&self, s: &Source, at: Option<&str>) -> Vec<Save> {
        let go = self.for_private();
        self.engine.look(|all| {
            let mut private = beside::private(all, &s.place.source);
            if go.contains(&s.place.source) {
                private.clear();
            }
            let ours = all.iter().filter(|(n, w)| {
                let goes = w.saving.source == s.place.source && w.held.is_none();
                goes && !private.contains(n) && !beside::goes_later(all, &w.saving, &go)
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
                id: format!(
                    "undone-{}-{}",
                    &to[..16.min(to.len())],
                    &hash(f.path.as_bytes())[..16]
                ),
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
            let id = save.id.clone();
            let it = Saving {
                undone: true,
                ..Saving::new(source, save)
            };
            self.engine.commit(&Change::Save(it), Some(&id))?;
        }
        Ok(())
    }

    fn follow_one(&self, s: &Source, at: Option<&str>, to: &str, by: By) -> Result<()> {
        let mut changed = s.repo.changed(at, to)?;
        let since = at.filter(|_| !changed.anew);
        let mut h = s.head(since, to, std::mem::take(&mut changed.saves));
        self.engine
            .look(|all| h.saves.retain(|i| beside::can_land(all, &h.source, i)));
        h.odd = changed.odd;
        if changed.anew {
            let odd = s.repo.each_file(to, |some| {
                h.files = on_disk(some, &mut h.all);
                self.engine.read_files(&h)
            })?;
            h.odd = odd.into_iter().map(|p| (p, true)).collect();
            h.files.clear();
            return self.engine.follow_head(&h).map(|_| ());
        }
        let from: BTreeMap<String, String> = changed
            .moved
            .into_iter()
            .map(|(from, to)| (to, from))
            .collect();
        for (path, bytes) in changed.files {
            h.files.push(OnDisk {
                from: from.get(&path).cloned(),
                was: changed.was.remove(&path),
                path,
                bytes,
            });
        }
        // First, so that it's there whenever the store is at this commit.
        if let Some(at) = since.filter(|_| by == By::Others) {
            self.keep_undone(s, at, to, &h.files)?;
        }
        let mut more: BTreeSet<String> = self.engine.look(|all| {
            let landed = all
                .values()
                .filter(|w| h.saves.iter().any(|s| s.id == w.saving.save.id));
            landed
                .flat_map(|w| beside::paths(&w.saving))
                .cloned()
                .collect()
        });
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
        self.engine.follow_head(&h).map(|_| ())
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

    /// Sends the source's commits to its remote, and takes in the ones there.
    pub fn push(&self, source: &str) -> Result<()> {
        let s = self.source(source)?;
        let mut why = match s.find_remote() {
            Ok(None) => None,
            Err(why) => Some(why),
            Ok(Some(remote)) => match s.repo.push(&remote) {
                Ok(Pushed::Done(_) | Pushed::Nothing) => None,
                Ok(Pushed::Waits(why)) => Some(why),
                Ok(Pushed::Conflict(files)) => Some(format!(
                    "changed here and in {}, merge them with git: {}",
                    remote.name,
                    files.join(", ")
                )),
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
