//! A brain's store and the log in front of it. A save is confirmed once the log has it on disk; the store's file catches up twice a second.

use crate::beside::{self, AllWaiting, Beside, Held, left_in_git, took};
use crate::disk::Io;
use crate::files::{self, Head, OnDisk, Pages, Went};
use crate::follow::{Commit, File, Followed};
use crate::log::{self, Log};
use crate::rows::{Change, Saving};
use crate::store::{Error, Reader, Result, Snapshot, Store, WriteTables, Writer, hex, json, refuse};
use crate::withdrawals::FOLDER;
use redb::Durability;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime};

const MOST_IN_A_GROUP: usize = 256;
/// Where a purged text can be after no read gives it any more: in Git's history if it was committed, in copies of the store made before, and in space of the
/// store's file and its log that isn't used again yet.
pub const STILL_IN: [&str; 3] = ["git_history", "older_backups", "free_space"];

#[derive(Clone)]
pub struct Options {
    pub cache_bytes: usize,
    pub io: Arc<Io>,
    /// The store takes in what the log holds once it is this big, if not before.
    pub log_bytes: u64,
    /// How often the store's file catches up. `None` for never by itself, as tests need it.
    pub every: Option<Duration>,
    /// How many of the newest changes keep the answer they gave. That a request was made is kept for good.
    pub answers_kept: u64,
    /// For a brain that follows Git: what reads its files. Such a brain is made, and made again, by `rebuild`.
    pub pages: Option<Arc<dyn Pages>>,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            cache_bytes: 64 << 20,
            io: Arc::default(),
            log_bytes: log::SIZE,
            every: Some(Duration::from_millis(500)),
            answers_kept: 250_000,
            pages: None,
        }
    }
}

/// One change as the log holds it: its request id, when it was asked for, and what.
pub(crate) type Logged = (Option<String>, u64, Change);
/// Asked in the same step as the write, with nothing in between. What it refuses isn't saved.
pub type Check = Box<dyn FnOnce(&Reader<WriteTables<'_>>) -> Result<()> + Send>;

type Answer = Arc<Mutex<Option<Result<Value>>>>;
struct Waiting {
    /// `Logged` as JSON, and read back from that, so a replay does what this save did.
    json: Vec<u8>,
    logged: Logged,
    payload: String,
    check: Mutex<Option<Check>>,
    /// It's written together with the one before it.
    goes_along: bool,
    answer: Answer,
}
#[derive(Default)]
struct Queue {
    waiting: VecDeque<Waiting>,
    saving: bool,
}

pub struct Inner {
    pub store: Store,
    log: Log,
    /// Where `beside` goes, in a brain that follows Git, and the saves that wait for it.
    beside: Option<PathBuf>,
    /// The newest change that is in there.
    beside_has: AtomicU64,
    waiting: Mutex<AllWaiting>,
    queue: Mutex<Queue>,
    saved: Condvar,
    checkpointing: Mutex<()>,
    /// The newest change that readers can see, and the newest that the store has on disk.
    applied: AtomicU64,
    durable: AtomicU64,
    /// Set when a disk error leaves it unknown whether a save landed. Only a restart, which reads the log, can tell.
    stopped: AtomicBool,
    closing: Mutex<bool>,
    wake: Condvar,
}

pub struct Engine {
    inner: Arc<Inner>,
    thread: Option<JoinHandle<()>>,
}
impl std::ops::Deref for Engine {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.inner
    }
}

impl Engine {
    pub fn open(dir: &Path, cache_bytes: usize) -> Result<Self> {
        Self::with(
            dir,
            &Options {
                cache_bytes,
                ..Options::default()
            },
        )
    }

    pub fn with(dir: &Path, o: &Options) -> Result<Self> {
        Self::on(Store::open_with(dir, o.cache_bytes, o.io.clone())?, dir, o)
    }
    /// `None` if there is no store here, or one that was begun and never finished. In a big brain a store takes long to open, so this looks and opens in one.
    pub fn if_whole(dir: &Path, o: &Options) -> Result<Option<Self>> {
        let store = Store::if_whole(dir, o.cache_bytes, o.io.clone())?;
        store.map(|s| Self::on(s, dir, o)).transpose()
    }
    fn on(mut store: Store, dir: &Path, o: &Options) -> Result<Self> {
        store.answers_kept = o.answers_kept;
        store.pages.clone_from(&o.pages);
        let mut applied = store.snapshot()?.applied;
        let durable = applied;
        let log_bytes = store.log_bytes()?;
        let len = |f: &str| std::fs::metadata(dir.join(f)).map_or(0, |m| m.len());
        if let Some(f) = log::FILES.iter().find(|f| len(f) < log_bytes) {
            return refuse(format!(
                "log_missing: {} holds the brain but not all of its {f}, and the last saves may be only there. Put it back, or build the store anew to go on without them",
                dir.display()
            ));
        }
        let at = o.pages.as_ref().map(|_| dir.join(beside::NAME));
        let (mut from, mut waiting, mut beside_has) = (applied, AllWaiting::new(), 0);
        if let Some(at) = &at {
            let Some(b) = Beside::read(at)? else {
                return refuse(format!(
                    "{}_missing: it holds the saves that Git doesn't have yet. Put it back. Without it, only what is in Git can be read again, into an empty folder",
                    beside::NAME
                ));
            };
            (from, waiting, beside_has) = (from.min(b.applied), b.waiting, b.applied);
        }
        let (log, saves) = Log::open(dir, store.id(), from, o.log_bytes, o.io.clone())?;
        // The files are this long by now, and nothing makes one shorter before this is on disk.
        if log_bytes != o.log_bytes {
            store.write(Durability::Immediate, |w| w.count("log", o.log_bytes))?;
        }
        for (last, json) in saves {
            let all: Vec<Logged> = serde_json::from_slice(&json)?;
            if last > applied {
                store.write(Durability::None, |w| {
                    // As when it was confirmed. What came from Git in between had numbers too, and is followed again.
                    w.count("applied", last - all.len() as u64)?;
                    for logged in &all {
                        apply_again(w, logged)?;
                    }
                    applied = w.applied()?;
                    Ok(())
                })?;
            }
            for (lsn, (_, at, change)) in (last + 1 - all.len() as u64..).zip(all) {
                if let Change::Save(s) = change {
                    took(&mut waiting, lsn, at, s);
                }
            }
        }
        // The store knows which of them are in Git by now.
        store.snapshot()?.unchecked().still_wait(&mut waiting)?;
        let inner = Arc::new(Inner {
            store,
            log,
            beside: at,
            beside_has: beside_has.into(),
            waiting: waiting.into(),
            queue: Mutex::default(),
            saved: Condvar::new(),
            checkpointing: Mutex::default(),
            applied: applied.into(),
            durable: durable.into(),
            stopped: AtomicBool::new(false),
            closing: Mutex::default(),
            wake: Condvar::new(),
        });
        let thread = o.every.map(|every| {
            let inner = inner.clone();
            std::thread::spawn(move || inner.keep_up(every))
        });
        Ok(Self { inner, thread })
    }
}
impl Drop for Engine {
    fn drop(&mut self) {
        *self.inner.closing.lock().unwrap() = true;
        self.inner.wake.notify_all();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        // The log has everything, so if this fails nothing is lost.
        let _ = self.inner.checkpoint();
    }
}

/// What the next request with the same number is compared by. The commit of a save says what was asked, and not how.
fn payload(w: &Writer, change: &Change, json: &str) -> String {
    match change {
        Change::Save(s) => files::asked(w.reader(), &s.save.asked()),
        _ => hex(&w.reader().names.hash(&["payload", json])),
    }
}
/// One that was confirmed before.
pub(crate) fn apply_again(w: &mut Writer, logged: &Logged) -> Result<()> {
    let json = String::from_utf8_lossy(&serde_json::to_vec(&logged.2)?).into_owned();
    let payload = payload(w, &logged.2, &json);
    w.again = true;
    let done = apply(w, logged, &payload).map(|_| ());
    w.again = false;
    done.map_err(|e| Error::Storage(format!("a confirmed save can't be applied again: {e}")))
}

/// Applies one change under the next number, and keeps the answer for its request.
fn apply(w: &mut Writer, (request, at, change): &Logged, payload: &str) -> Result<Value> {
    let lsn = w.applied()? + 1;
    let answer = w.apply(change, lsn, *at)?;
    w.count("applied", lsn)?;
    if let Some(r) = request {
        w.answer(r, payload, lsn, &answer)?;
    }
    Ok(answer)
}

/// For each file, the number of the newest save of it that is in these commits. 1, which is older than any, if one waits that isn't.
fn saves_of(waiting: &AllWaiting, h: &Head) -> HashMap<String, u64> {
    let mut all = HashMap::new();
    let ours = (waiting.iter()).filter(|(_, w)| w.held.is_none() && w.saving.source == h.source);
    let landed: HashSet<&String> = h.saves.iter().map(|s| &s.id).collect();
    for (lsn, w) in ours {
        let is_in = landed.contains(&w.saving.save.id);
        for f in &w.saving.save.files {
            for path in std::iter::once(&f.path).chain(&f.from) {
                let n = all.entry(path.clone()).or_insert(1);
                *n = if is_in { *lsn } else { *n };
            }
        }
    }
    all
}

/// Otherwise a page could go on showing a save that is in Git no more, or never was.
fn has_all_of(s: &Saving, files: &[OnDisk]) -> Result<()> {
    has_all(s, &files.iter().map(|f| &f.path).collect())
}
fn has_all(s: &Saving, there: &HashSet<&String>) -> Result<()> {
    match files::on_disk(s).iter().find(|f| !there.contains(&f.path)) {
        Some(f) => refuse(format!(
            "file_missing: {} was saved, and nobody says how Git has it",
            f.path
        )),
        None => Ok(()),
    }
}

pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

impl Inner {
    /// Returns once the change is on disk in the log and readers can see it. A purge also says where the text can still be.
    pub fn commit(&self, change: &Change, request: Option<&str>) -> Result<Value> {
        self.commit_if(change, request, None)
    }
    pub fn commit_if(
        &self,
        change: &Change,
        request: Option<&str>,
        check: Option<Check>,
    ) -> Result<Value> {
        let goes_along = matches!(
            change,
            Change::Save(_)
                | Change::PutMember(_)
                | Change::PutSource(_)
                | Change::OpenPrivateSource { .. }
                | Change::PutSettings(_)
                | Change::WithdrawFact { .. }
                | Change::PurgeFact { .. }
        );
        if self.beside.is_some() && !goes_along {
            return refuse("not_in_a_file: this brain follows Git, so save the page's file");
        }
        self.log_and_note(&[(change, request)], check)
    }
    fn log_and_note(&self, all: &[(&Change, Option<&str>)], check: Option<Check>) -> Result<Value> {
        let mut answer = self.log(all, check)?;
        let is_purge = all.iter().any(|c| c.0.is_purge());
        if let Some(to) = &self.beside
            && (is_purge || self.store.snapshot()?.only_here > self.beside_has.load(SeqCst))
        {
            // What it said, or is private from then on, is known beside the store too, also if the store is lost.
            let now = self.store.snapshot()?.applied;
            let _one = self.checkpointing.lock().unwrap();
            // Somebody who waited as well may have written it along.
            if self.beside_has.load(SeqCst) < now {
                self.write_beside(to)
                    .inspect_err(|_| self.stopped.store(true, SeqCst))?;
            }
        }
        if is_purge {
            answer["still_in"] = STILL_IN.as_slice().into();
        }
        Ok(answer)
    }

    /// Saves that belong together, like the two of a page that goes to another source: all of them are on disk or none. The answer is that of the first.
    pub fn commit_together(&self, all: &[&Saving], check: Option<Check>) -> Result<Value> {
        let all: Vec<_> = (all.iter())
            .map(|s| (Change::Save((*s).clone()), &*s.save.id))
            .collect();
        let all: Vec<_> = all.iter().map(|(c, id)| (c, Some(*id))).collect();
        self.log_and_note(&all, check)
    }

    /// Saves that arrive while another is being written go together as one write. `check` is for the first of `all`, and the answer is its.
    fn log(&self, all: &[(&Change, Option<&str>)], check: Option<Check>) -> Result<Value> {
        let answer = Answer::default();
        let (mut new, mut check) = (Vec::new(), check);
        for (change, request) in all {
            // In the shape the log gives it. Found out later, it would stop the brain, not only this save.
            let what = json(change)?;
            let json = [
                b"[",
                &json(request)?[..],
                b",",
                now().to_string().as_bytes(),
                b",",
                &what,
                b"]",
            ]
            .concat();
            let logged: Logged = serde_json::from_slice(&json)?;
            self.warm(change, *request)?;
            new.push(Waiting {
                json,
                logged,
                payload: String::from_utf8_lossy(&what).into_owned(),
                check: check.take().into(),
                goes_along: !new.is_empty(),
                answer: if new.is_empty() {
                    answer.clone()
                } else {
                    Answer::default()
                },
            });
        }
        let mut queue = self.queue.lock().unwrap();
        queue.waiting.extend(new);
        loop {
            if let Some(a) = answer.lock().unwrap().take() {
                return a;
            }
            if queue.saving {
                queue = self.saved.wait(queue).unwrap();
                continue;
            }
            // Nobody is saving, so this caller saves for everyone who waits.
            queue.saving = true;
            let mut n = queue.waiting.len().min(MOST_IN_A_GROUP);
            while queue.waiting.get(n).is_some_and(|w| w.goes_along) {
                n += 1;
            }
            let group: Vec<Waiting> = queue.waiting.drain(..n).collect();
            drop(queue);
            let answers = self.save(&group);
            if answers.is_err() {
                self.stopped.store(true, SeqCst);
            }
            for (i, w) in group.iter().enumerate() {
                *w.answer.lock().unwrap() = Some(match &answers {
                    Ok(all) => all[i].clone().map_err(Error::Refused),
                    Err(e) => Err(Error::Storage(format!("outcome unknown, restart: {e}"))),
                });
            }
            queue = self.queue.lock().unwrap();
            queue.saving = false;
            self.saved.notify_all();
        }
    }

    /// Reads what the save will need, on the caller's own thread, so disk reads happen side by side and not one by one behind the lock.
    fn warm(&self, change: &Change, request: Option<&str>) -> Result<()> {
        let v = self.store.snapshot()?;
        v.unchecked().warm(change.plain(), request)
    }

    fn save(&self, group: &[Waiting]) -> Result<Vec<std::result::Result<Value, String>>> {
        if self.stopped.load(SeqCst) {
            return Err(Error::Storage("stopped after a disk error".into()));
        }
        // One that was refused after it, or one it belongs to, had written something. Nothing of that may stay, so the others are saved without them.
        let mut refused = HashMap::<usize, String>::new();
        let done = loop {
            let before = refused.len();
            match self.save_without(group, &mut refused) {
                Err(Error::Refused(_)) if refused.len() > before => {}
                done => break done,
            }
        };
        let (answers, last) = done?;
        self.applied.store(last, SeqCst);
        if self.log.is_full() {
            self.checkpoint()?;
        }
        Ok(answers)
    }
    fn save_without(
        &self,
        group: &[Waiting],
        refused: &mut HashMap<usize, String>,
    ) -> Result<(Vec<std::result::Result<Value, String>>, u64)> {
        self.store.write(Durability::None, |w| {
            let (mut answers, mut new) = (Vec::new(), Vec::new());
            for (i, one) in group.iter().enumerate() {
                if let Some(why) = refused.get(&i) {
                    answers.push(Err(why.clone()));
                    continue;
                }
                w.wrote = false;
                let payload = payload(w, &one.logged.2, &one.payload);
                let known = match &one.logged.0 {
                    Some(r) => w.answered(r, &payload),
                    None => Ok(None),
                };
                let answer = match known {
                    Ok(Some(done)) => Ok(done),
                    Ok(None) => {
                        let check = one.check.lock().unwrap().take();
                        check
                            .map_or(Ok(()), |c| c(w.reader()))
                            .and_then(|()| apply(w, &one.logged, &payload))
                            .inspect(|_| new.push(one))
                    }
                    Err(e) => Err(e),
                };
                answers.push(match answer {
                    Ok(v) => Ok(v),
                    Err(Error::Refused(why)) => {
                        let first = (0..=i).rfind(|n| !group[*n].goes_along).unwrap_or(i);
                        let more = group[i + 1..].iter().take_while(|w| w.goes_along).count();
                        refused.extend((first..=i + more).map(|n| (n, why.clone())));
                        if w.wrote || first < i {
                            return refuse(why);
                        }
                        Err(why)
                    }
                    Err(e) => return Err(e),
                });
            }
            let last = w.applied()?;
            if !new.is_empty() {
                // Readers see nothing of this transaction until the log has it.
                let all: Vec<&[u8]> = new.iter().map(|o| &o.json[..]).collect();
                self.log
                    .append(last, &[b"[", &all.join(&b","[..])[..], b"]"].concat())?;
                // Before anybody can see it in the store, so nobody finds it there and not here.
                let mut waiting = self.waiting.lock().unwrap();
                for (lsn, one) in (last + 1 - new.len() as u64..).zip(&new) {
                    if let (_, at, Change::Save(s)) = &one.logged {
                        took(&mut waiting, lsn, *at, s.clone());
                    }
                }
            }
            Ok((answers, last))
        })
    }

    /// After a write that failed. It can be read as before, and saves nothing until it's opened again.
    pub fn stopped(&self) -> bool {
        self.stopped.load(SeqCst)
    }

    /// Brings the store's file up to date, so a restart has little to read from the log.
    pub fn checkpoint(&self) -> Result<u64> {
        let _one = self.checkpointing.lock().unwrap();
        if self.applied.load(SeqCst) == self.durable.load(SeqCst) {
            return Ok(self.durable.load(SeqCst));
        }
        if self.stopped.load(SeqCst) {
            return Err(Error::Storage("stopped after a disk error".into()));
        }
        // What a failed commit left is known only after a restart, so nothing is saved until then.
        let stop = |_: &Error| self.stopped.store(true, SeqCst);
        // Writing `beside` costs all that waits, so it's done when the log is needed again.
        let turns = self.beside.is_none() || self.log.is_full();
        let first = || if turns { self.log.turn() } else { Ok(()) };
        let applied = self.store.checkpoint(first).inspect_err(stop)?;
        self.durable.store(applied, SeqCst);
        if turns {
            if let Some(to) = &self.beside {
                self.write_beside(to).inspect_err(stop)?;
            }
            self.log.taken(applied);
        }
        Ok(applied)
    }
    fn write_beside(&self, to: &Path) -> Result<()> {
        let all = Beside::of(&self.store, || self.waiting.lock().unwrap().clone())?;
        all.write(to, &self.store.io)?;
        self.beside_has.fetch_max(all.applied, SeqCst);
        Ok(())
    }
    /// Everything of a brain following Git that Git doesn't have, in one file: the saves that wait, private pages among them, who is in, and what was
    /// purged. With it and the repositories, `Rebuild::from_copy` makes the brain again.
    pub fn copy_beside(&self, to: &Path) -> Result<()> {
        let Some(dir) = self.beside.as_deref().and_then(Path::parent) else {
            return refuse("no_files_here: this brain doesn't follow Git");
        };
        // A link stays one, and leads to the new copy.
        let to = &to.canonicalize().unwrap_or_else(|_| to.into());
        let line = beside::restored_as(dir)?;
        if to.exists() {
            let there = Beside::read(to).ok().flatten();
            let ours = there.filter(|b| b.brain().is_ok_and(|b| b == self.store.id()));
            let Some(there) = ours else {
                return refuse(format!(
                    "not_a_backup: {} is another file or of another brain, and stays as it is",
                    to.display()
                ));
            };
            if there.line != line {
                return refuse(format!(
                    "backup_of_another_machine: {} is a backup of this brain as it is on another machine, or was before it was restored here, and can have what this one lacks. It stays as it is. Give another file, or remove this one if you are sure that nobody needs it",
                    to.display()
                ));
            }
        }
        let _one = self.checkpointing.lock().unwrap();
        // The log isn't there to make up for it, so no save may be between the store and those that wait.
        let mut all = self
            .store
            .between_saves(|| Beside::of(&self.store, || self.waiting.lock().unwrap().clone()))?;
        all.line = line;
        // Then only a restart, which reads the log, knows what was saved.
        if self.stopped.load(SeqCst) {
            return Err(Error::Storage("stopped after a disk error".into()));
        }
        all.write_new(to, &self.store.io)
    }

    /// These saves wait for Git, by their ids, and these files of them are in folders that are kept out of it by now. So they stay here for good, and what such
    /// a save withdraws with them, also if another save is about those files one day.
    pub fn keep_out(&self, files: &BTreeMap<String, Vec<String>>) -> Result<()> {
        if files.is_empty() {
            return Ok(());
        }
        self.with_git(|s| {
            s.with_git(|w, _| {
                let mut waiting = self.waiting.lock().unwrap();
                let those: Vec<(u64, &Vec<String>)> = (waiting.iter())
                    .filter_map(|(n, w)| Some((*n, files.get(&w.saving.save.id)?)))
                    .collect();
                if those.is_empty() {
                    return Ok(None);
                }
                for (n, paths) in those {
                    let Some(it) = waiting.get_mut(&n) else { continue };
                    let it = Arc::make_mut(&mut it.saving);
                    let withdrawn: Vec<String> = it.save.files.iter().map(|f| &f.path).filter(|p| p.starts_with(FOLDER)).cloned().collect();
                    it.beside.extend(withdrawn);
                    it.beside.extend_from_slice(paths);
                }
                w.only_here()?;
                Ok(Some(Vec::new()))
            })
        })?;
        Ok(())
    }

    /// This save waits although the commit that has it is noted. It doesn't any more, and its files are as `h` says Git has them.
    pub fn has_landed(&self, h: &Head, id: &str) -> Result<()> {
        let Some(pages) = self.store.pages.clone() else {
            return refuse("no_files_here: this brain doesn't follow Git");
        };
        let read = self.read_from_git(&*pages, h);
        self.with_git(|s| {
            s.with_git(|w, lsn| {
                let mut waiting = self.waiting.lock().unwrap();
                let it = waiting.iter().find(|w| w.1.saving.save.id == id);
                let Some((n, it)) = it.map(|(n, w)| (*n, w.saving.clone())) else {
                    return Ok(None);
                };
                has_all_of(&it, &h.files)?;
                w.lands(id)?;
                w.not_waited_for(&it, n)?;
                waiting.remove(&n);
                let save = saves_of(&waiting, h);
                drop(waiting);
                let save = |p: &str| save.get(p).copied().unwrap_or(0);
                w.read_files(&h.source, read, save, &h.at, lsn).map(Some)
            })
        })?;
        Ok(())
    }
    /// The store and the saves that wait, with no save between the two.
    pub(crate) fn now_and_waiting(&self) -> (Result<Snapshot<'_>>, AllWaiting) {
        self.store.between_saves(|| (self.store.snapshot(), self.waiting.lock().unwrap().clone()))
    }

    /// What the saves that wait say, without a copy of them.
    pub fn look<T>(&self, at: impl FnOnce(&AllWaiting) -> T) -> T {
        at(&self.waiting.lock().unwrap())
    }
    /// The saves of this source that Git doesn't have yet.
    pub fn waiting(&self, source: &str) -> AllWaiting {
        let mut all = self.waiting.lock().unwrap().clone();
        all.retain(|_, w| w.saving.source == source);
        all
    }
    /// The store goes to a newer commit: `None` if it's at it already. A page with a save that Git doesn't have yet stays as it is.
    pub fn follow_head(&self, h: &Head) -> Result<Option<Vec<Followed>>> {
        let Some(pages) = self.store.pages.clone() else {
            return refuse("no_files_here: this brain doesn't follow Git");
        };
        let landed: HashSet<&String> = h.saves.iter().map(|s| &s.id).collect();
        let landed = |w: &beside::Waiting| landed.contains(&w.saving.save.id);
        let there = h.files.iter().map(|f| &f.path).collect();
        // Without `since`, they were given before.
        let waiting = self.waiting(&h.source);
        for w in waiting.values().filter(|w| h.since.is_some() && landed(w)) {
            has_all(&w.saving, &there)?;
        }
        let mut read = self.read_from_git(&*pages, h);
        self.with_git(|s| {
            s.with_git(|w, lsn| {
                if h.since.is_some() {
                    files::come_now(&mut read);
                }
                let save = saves_of(&self.waiting.lock().unwrap(), h);
                w.follow_head(h, read, |p| save.get(p).copied().unwrap_or(0), &*pages, lsn)
            })
            .inspect(|_| {
                self.waiting.lock().unwrap().retain(|_, w| !landed(w));
            })
        })
    }
    fn read_from_git(&self, pages: &dyn Pages, h: &Head) -> Vec<files::Read> {
        let mut read = files::read(pages, &h.source, &h.files);
        let waiting = self.waiting.lock().unwrap();
        let gone = left_in_git(&waiting, h);
        let is_left = |f: &&OnDisk| f.bytes.as_deref().is_some_and(|b| gone.contains(&(f.path.as_str(), b)));
        let left: HashSet<&String> = h.files.iter().filter(is_left).map(|f| &f.path).collect();
        read.retain(|r| !left.contains(&r.path));
        read
    }
    /// Some of the files of a commit that `follow_head` will be given without `since`.
    pub fn read_files(&self, h: &Head) -> Result<()> {
        let Some(pages) = self.store.pages.clone() else {
            return refuse("no_files_here: this brain doesn't follow Git");
        };
        let read = self.read_from_git(&*pages, h);
        self.with_git(|s| {
            s.with_git(|w, lsn| {
                let save = saves_of(&self.waiting.lock().unwrap(), h);
                let save = |p: &str| save.get(p).copied().unwrap_or(0);
                w.read_files(&h.source, read, save, &h.at, lsn).map(Some)
            })
        })?;
        Ok(())
    }
    /// See `Writer::will_be_called`. Before `read_files`.
    pub fn will_be_called(&self, source: &str, all: &[(String, String)]) -> Result<()> {
        self.with_git(|s| {
            s.with_git(|w, _| {
                let closed = self.look(|all| beside::opens(all, source));
                let closed = closed.iter().filter_map(|p| w.pages.as_ref()?.slug(p));
                let closed = closed.collect();
                w.will_be_called(source, all, &closed)?;
                Ok(Some(Vec::new()))
            })
        })?;
        Ok(())
    }
    /// See `Writer::text_went`. Before the commit with that.
    pub fn text_went(&self, source: &str, all: &[Went]) -> Result<()> {
        self.with_git(|s| {
            s.with_git(|w, lsn| w.text_went(source, all, lsn).map(|()| Some(Vec::new())))
        })?;
        Ok(())
    }
    /// Pages that had other names before the store knew them: what they are called, and what they were.
    pub fn were_called(&self, source: &str, all: &[(String, String)]) -> Result<()> {
        self.with_git(|s| {
            s.with_git(|w, lsn| w.were_called(source, all, lsn).map(|()| Some(Vec::new())))
        })?;
        Ok(())
    }
    /// Somebody changed the same lines in Git. The save is kept until a new one settles it, and all its files are as Git has them: `now`.
    pub fn hold(&self, source: &str, id: &str, now: &[OnDisk], at: &str) -> Result<()> {
        let Some(pages) = self.store.pages.clone() else {
            return refuse("no_files_here: this brain doesn't follow Git");
        };
        self.with_git(|s| {
            s.with_git(|w, lsn| {
                let mut waiting = self.waiting.lock().unwrap();
                // Once Git has taken the page out of its old source, others can have made one of that name there.
                let is_there = |w: &beside::Waiting| w.held.is_none() && w.saving.after == id;
                let is_back = waiting.values().any(is_there);
                let Some((&n, it)) = waiting.iter_mut().find(|w| w.1.saving.save.id == id) else {
                    return Ok(None);
                };
                has_all_of(&it.saving, now)?;
                it.held = Some(Held::Conflict);
                w.holds(id, Held::Conflict)?;
                w.not_waited_for(&it.saving, n)?;
                // Another save of the same file may still go to Git.
                let here = Head {
                    source: source.into(),
                    ..Head::default()
                };
                let newer = saves_of(&waiting, &here);
                // Git's text is private again, unless a later save opens it as well.
                let moved = waiting[&n].saving.clone();
                let mut closed = waiting[&n].saving.opens.clone();
                closed.retain(|_| waiting[&n].saving.after.is_empty());
                let mut later = waiting.clone();
                later.retain(|_, w| w.held.is_none());
                let later = beside::opens(&later, source);
                closed.retain(|p| !later.contains(p));
                drop(waiting);
                for slug in closed.iter().filter_map(|p| pages.slug(p)) {
                    w.closes(source, &slug, lsn)?;
                }
                if is_back {
                    w.comes_back(&moved, &*pages, lsn)?;
                }
                let mut now = now.to_vec();
                now.retain(|f| !newer.contains_key(&f.path));
                let read = files::read(&*pages, source, &now);
                w.read_files(source, read, |_| 0, at, lsn).map(Some)
            })
        })?;
        Ok(())
    }

    /// Follows one commit in Git: `None` if the store is at it already. Once this returns, it's on disk.
    pub fn follow(&self, commit: &Commit) -> Result<Option<Vec<Followed>>> {
        self.with_git(|s| s.follow(commit))
    }
    /// See `Store::put_files`.
    pub fn put_files(&self, source: &str, files: &[File], at: &str) -> Result<Vec<Followed>> {
        self.with_git(|s| s.put_files(source, files, at))
    }
    fn with_git<T>(&self, files: impl FnOnce(&Store) -> Result<T>) -> Result<T> {
        let _one = self.checkpointing.lock().unwrap();
        if self.stopped.load(SeqCst) {
            return Err(Error::Storage("stopped after a disk error".into()));
        }
        let done = files(&self.store).inspect_err(|e| {
            if !matches!(e, Error::Refused(_)) {
                self.stopped.store(true, SeqCst);
            }
        })?;
        let applied = self.store.snapshot()?.applied;
        self.applied.fetch_max(applied, SeqCst);
        if let Some(to) = &self.beside
            && self.store.snapshot()?.only_here > self.beside_has.load(SeqCst)
        {
            // The log doesn't have it, so it would be gone with the store.
            self.write_beside(to)
                .inspect_err(|_| self.stopped.store(true, SeqCst))?;
        }
        Ok(done)
    }

    fn keep_up(&self, every: Duration) {
        let mut closing = self.closing.lock().unwrap();
        while !*closing {
            drop(closing);
            // An error stops the saves as well, and those say so.
            let _ = self.checkpoint();
            closing = self.closing.lock().unwrap();
            if !*closing {
                closing = self.wake.wait_timeout(closing, every).unwrap().0;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::{Pages, Text};
    use crate::rebuild::Rebuild;
    use crate::rows::{Page, Source};
    use gbrain_git::{Base, Bytes, File, Save, Who};

    struct Plain;
    impl Pages for Plain {
        fn slug(&self, path: &str) -> Option<String> {
            path.strip_suffix(".md").map(Into::into)
        }
        fn read(&self, source: &str, path: &str, bytes: &[u8]) -> std::result::Result<Option<Text>, String> {
            let mut t = Text::default();
            t.content.page = Page { source: source.into(), slug: self.slug(path).unwrap(), title: path.into(), ..Page::default() };
            t.content.body.truth = String::from_utf8_lossy(bytes).into();
            Ok(Some(t))
        }
    }
    fn left(e: &Engine) -> Vec<String> {
        e.waiting("s").into_values().map(|w| w.saving.save.id.clone()).collect()
    }

    /// As after a move in which agents went on saving: nobody can save while the files of such a commit are read.
    #[test]
    fn one_commit_with_thousands_of_saves_is_read_at_once() {
        let dir = std::env::temp_dir().join(format!("gbrain-many-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let o = Options { every: None, pages: Some(Arc::new(Plain)), ..Options::default() };
        Rebuild::begin(&dir, &o).unwrap().unwrap().finish().unwrap();
        let e = Engine::with(&dir, &o).unwrap();
        let mut h = Head { source: "s".into(), ..Head::default() };
        for n in 0..6000 {
            let (id, path) = (format!("save-{n}"), format!("page-{n}.md"));
            let file = File { path: path.clone(), bytes: Some(Bytes(b"text".to_vec())), base: Base::Nothing, from: None };
            let who = Who { name: "gbrain".into(), email: String::new() };
            let save = Save { id: id.clone(), files: vec![file], who, with: String::new(), why: String::new(), at: 1, settles: Vec::new(), asked: String::new() };
            let waits = beside::Waiting { at: 1, held: None, saving: Arc::new(Saving::new("s", save)) };
            e.waiting.lock().unwrap().insert(n, waits);
            h.saves.push(gbrain_git::InGit { id, asked: String::new(), commit: "one".into() });
            h.files.push(OnDisk { path, bytes: Some(b"text".to_vec()), ..OnDisk::default() });
        }
        let began = std::time::Instant::now();
        assert_eq!(e.read_from_git(&Plain, &h).len(), 6000);
        assert!(began.elapsed() < Duration::from_secs(20), "{:?}", began.elapsed());
        e.waiting.lock().unwrap().clear();
        drop(e);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Purges that wait for each other are written beside the store together, and none is answered before its own is there.
    #[test]
    fn a_purge_is_beside_the_store_once_it_is_answered() {
        let dir = std::env::temp_dir().join(format!("gbrain-beside-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let o = Options { every: None, pages: Some(Arc::new(Plain)), ..Options::default() };
        Rebuild::begin(&dir, &o).unwrap().unwrap().finish().unwrap();
        let e = Engine::with(&dir, &o).unwrap();
        e.commit(&Change::PutSource(Source { id: "s".into(), ..Source::default() }), None).unwrap();
        let save = |id: &str, path: &str, is_purge: bool| {
            let text = (!is_purge).then(|| Bytes(b"text".to_vec()));
            let file = File { path: path.into(), bytes: text, base: Base::Nothing, from: None };
            let who = Who { name: "gbrain".into(), email: String::new() };
            let save = Save { id: id.into(), files: vec![file], who, with: String::new(), why: String::new(), at: 1, settles: Vec::new(), asked: String::new() };
            let purges = is_purge.then(|| path.to_string()).into_iter().collect();
            e.commit(&Change::Save(Saving { purges, ..Saving::new("s", save) }), None).unwrap();
        };
        std::thread::scope(|all| {
            for who in 0..8 {
                let (save, to) = (&save, e.beside.as_deref().unwrap());
                all.spawn(move || {
                    for n in 0..20 {
                        let (id, path) = (format!("purge-{who}-{n}"), format!("page-{who}-{n}.md"));
                        save(&format!("open-{who}-{n}"), &path, false);
                        save(&id, &path, true);
                        let there = Beside::read(to).unwrap().unwrap();
                        assert!(there.waiting.values().any(|w| w.saving.save.id == id), "{id}");
                    }
                });
            }
        });
        drop(e);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// What an older version left behind: it noted the commit of a save that came with a copy, and the save still waited.
    #[test]
    fn a_save_whose_commit_was_noted_waits_no_more() {
        let dir = std::env::temp_dir().join(format!("gbrain-landed-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let o = Options { every: None, pages: Some(Arc::new(Plain)), ..Options::default() };
        Rebuild::begin(&dir, &o).unwrap().unwrap().finish().unwrap();
        let e = Engine::with(&dir, &o).unwrap();
        e.commit(&Change::PutSource(Source { id: "s".into(), ..Source::default() }), None).unwrap();
        for (id, path) in [("copied-1", "a.md"), ("copied-2", "b.md")] {
            let file = File { path: path.into(), bytes: Some(Bytes(b"text".to_vec())), base: Base::Nothing, from: None };
            let who = Who { name: "gbrain".into(), email: String::new() };
            let save = Save { id: id.into(), files: vec![file], who, with: String::new(), why: String::new(), at: 1, settles: Vec::new(), asked: String::new() };
            e.commit(&Change::Save(Saving::new("s", save)), None).unwrap();
        }
        let noted = |w: &mut crate::store::Writer, lsn| w.answer("copied-1", "", lsn, &serde_json::json!({ "commit": "one" })).map(|()| Some(Vec::new()));
        e.with_git(|s| s.with_git(noted)).unwrap();
        assert_eq!(left(&e), ["copied-1", "copied-2"]);
        let is_noted = |id| e.store.snapshot().unwrap().unchecked().has_commit(id).unwrap();
        assert_eq!((is_noted("copied-1"), is_noted("copied-2"), is_noted("copied-3")), (true, false, false));
        // Its file is as Git has it by now, in the same step.
        let now = OnDisk { path: "a.md".into(), bytes: Some(b"newer".to_vec()), ..OnDisk::default() };
        let h = Head { source: "s".into(), files: vec![now], ..Head::default() };
        e.has_landed(&h, "copied-1").unwrap();
        e.has_landed(&h, "copied-1").unwrap();
        assert_eq!(left(&e), ["copied-2"]);
        drop(e);
        let e = Engine::with(&dir, &o).unwrap();
        assert_eq!(left(&e), ["copied-2"]);
        let v = e.store.snapshot().unwrap();
        let page = |slug| v.unchecked().page_from("s", slug, &format!("{slug}.md")).unwrap().unwrap();
        assert_eq!((page("a").1.waits, page("b").1.waits > 0), (0, true));
        let says = |slug| v.unchecked().get::<crate::rows::Body>(page(slug).0, 0).unwrap().unwrap().truth;
        assert_eq!((&*says("a"), &*says("b")), ("newer", "text"));
        drop(v);
        drop(e);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
