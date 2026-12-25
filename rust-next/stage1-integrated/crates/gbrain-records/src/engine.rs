//! A brain's store and the log in front of it. A save is confirmed once the log has it on disk; the store's file catches up twice a second.

use crate::disk::Io;
use crate::log::{self, Log};
use crate::rows::Change;
use crate::store::{Error, Result, Store, Writer, hex, json, refuse};
use redb::Durability;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime};

const MOST_IN_A_GROUP: usize = 256;
/// How long the end of a purge waits for open reads each time it tries.
const READS: Duration = Duration::from_millis(200);

#[derive(Clone)]
pub struct Options {
    pub cache_bytes: usize,
    pub io: Arc<Io>,
    /// The store takes in what the log holds once it is this big, if not before.
    pub log_bytes: u64,
    /// How often the store's file catches up and unfinished purges go on. `None` for never by itself, as tests need it.
    pub every: Option<Duration>,
    /// How many of the newest changes keep the answer they gave. That a request was made is kept for good.
    pub answers_kept: u64,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            cache_bytes: 64 << 20,
            io: Arc::default(),
            log_bytes: log::SIZE,
            every: Some(Duration::from_millis(500)),
            answers_kept: 250_000,
        }
    }
}

/// One change as the log holds it: its request id, when it was asked for, and what.
type Logged = (Option<String>, u64, Change);

type Answer = Arc<Mutex<Option<Result<Value>>>>;
struct Waiting {
    /// `Logged` as JSON, and read back from that, so a replay does what this save did.
    json: Vec<u8>,
    logged: Logged,
    payload: String,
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
        let mut store = Store::open_with(dir, o.cache_bytes, o.io.clone())?;
        store.answers_kept = o.answers_kept;
        let mut applied = store.snapshot()?.applied;
        let durable = applied;
        let log_bytes = store.log_bytes()?;
        let len = |f: &str| std::fs::metadata(dir.join(f)).map_or(0, |m| m.len());
        if let Some(f) = log::FILES.iter().find(|f| len(f) < log_bytes) {
            return refuse(format!(
                "log_missing: {} holds the brain but not all of its {f}, and the last saves may be only there. Put it back, or restore from records.redb into an empty folder to go on without them",
                dir.display()
            ));
        }
        let (log, saves) = Log::open(dir, store.id(), applied, o.log_bytes, o.io.clone())?;
        // The files are this long by now, and nothing makes one shorter before this is on disk.
        if log_bytes != o.log_bytes {
            store.write(Durability::Immediate, |w| w.count("log", o.log_bytes))?;
        }
        for json in saves {
            let all: Vec<Logged> = serde_json::from_slice(&json)?;
            store.write(Durability::None, |w| {
                for logged in &all {
                    let payload = payload(w, &serde_json::to_vec(&logged.2)?);
                    apply(w, logged, &payload).map_err(|e| {
                        Error::Storage(format!("a confirmed save can't be applied again: {e}"))
                    })?;
                }
                applied = w.applied()?;
                Ok(())
            })?;
        }
        let inner = Arc::new(Inner {
            store,
            log,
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

fn payload(w: &Writer, change: &[u8]) -> String {
    let change = String::from_utf8_lossy(change);
    hex(&w.reader().names.hash(&["payload", &change]))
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

pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

impl Inner {
    /// Returns once the change is on disk in the log and readers can see it. A purge also says whether it is finished. Asked again with the same
    /// request, it answers as things are then.
    pub fn commit(&self, change: &Change, request: Option<&str>) -> Result<Value> {
        let mut answer = self.log(change, request)?;
        if change.is_purge() {
            answer["finished"] = self.store.purges_finished()?.into();
            self.wake.notify_all();
        }
        Ok(answer)
    }

    /// Saves that arrive while another is being written go together as one write.
    fn log(&self, change: &Change, request: Option<&str>) -> Result<Value> {
        // In the shape the log gives it. Found out later, it would stop the brain, not only this save.
        let what = json(change)?;
        let json = [
            b"[",
            &json(&request)?[..],
            b",",
            now().to_string().as_bytes(),
            b",",
            &what,
            b"]",
        ]
        .concat();
        let logged: Logged = serde_json::from_slice(&json)?;
        self.warm(change, request)?;
        let answer = Answer::default();
        let mut queue = self.queue.lock().unwrap();
        queue.waiting.push_back(Waiting {
            json,
            logged,
            payload: String::from_utf8_lossy(&what).into_owned(),
            answer: answer.clone(),
        });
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
            let n = queue.waiting.len().min(MOST_IN_A_GROUP);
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
        // A change that was refused after it had written something. Nothing of it may stay, so the others are saved without it.
        let mut refused = HashMap::<usize, String>::new();
        let mut again = None;
        let done = loop {
            let done = self.save_without(group, &refused, &mut again);
            match again.take() {
                Some((i, why)) => refused.insert(i, why),
                None => break done,
            };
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
        refused: &HashMap<usize, String>,
        again: &mut Option<(usize, String)>,
    ) -> Result<(Vec<std::result::Result<Value, String>>, u64)> {
        self.store.write(Durability::None, |w| {
            let (mut answers, mut new) = (Vec::new(), Vec::new());
            for (i, one) in group.iter().enumerate() {
                if let Some(why) = refused.get(&i) {
                    answers.push(Err(why.clone()));
                    continue;
                }
                w.wrote = false;
                let payload = payload(w, one.payload.as_bytes());
                let known = match &one.logged.0 {
                    Some(r) => w.answered(r, &payload),
                    None => Ok(None),
                };
                let answer = match known {
                    Ok(Some(done)) => Ok(done),
                    Ok(None) => {
                        apply(w, &one.logged, &payload).inspect(|_| new.push(&one.json[..]))
                    }
                    Err(e) => Err(e),
                };
                answers.push(match answer {
                    Ok(v) => Ok(v),
                    Err(Error::Refused(why)) if w.wrote => {
                        *again = Some((i, why.clone()));
                        return refuse(why);
                    }
                    Err(Error::Refused(why)) => Err(why),
                    Err(e) => return Err(e),
                });
            }
            let last = w.applied()?;
            if !new.is_empty() {
                // Readers see nothing of this transaction until the log has it.
                self.log
                    .append(last, &[b"[", &new.join(&b","[..])[..], b"]"].concat())?;
            }
            Ok((answers, last))
        })
    }

    /// Brings the store's file up to date, so a restart has little to read from the log.
    pub fn checkpoint(&self) -> Result<u64> {
        let _one = self.checkpointing.lock().unwrap();
        if self.applied.load(SeqCst) == self.durable.load(SeqCst) {
            return Ok(self.durable.load(SeqCst));
        }
        self.catch_up(false)
    }
    /// For who holds `checkpointing`.
    fn catch_up(&self, turn_if_empty: bool) -> Result<u64> {
        if self.stopped.load(SeqCst) {
            return Err(Error::Storage("stopped after a disk error".into()));
        }
        // What a failed commit left is known only after a restart, so nothing is saved until then.
        let stop = |_: &Error| self.stopped.store(true, SeqCst);
        let applied = self
            .store
            .checkpoint(|| self.log.turn(turn_if_empty))
            .inspect_err(stop)?;
        self.taken(applied);
        Ok(applied)
    }
    fn taken(&self, applied: u64) {
        self.log.taken(applied);
        self.durable.store(applied, SeqCst);
    }

    /// The rest of every purge: nothing of the text stays in the log or in free space of the store's file. Any step can be repeated. `false`: a read
    /// that began before is still open, also that of a backup being made.
    pub fn finish_purges(&self, wait: Duration) -> Result<bool> {
        let _one = self.checkpointing.lock().unwrap();
        let purges = self.store.unfinished_purges()?;
        if purges.is_none() {
            return Ok(true);
        }
        // Each file in turn, while saves go to the other.
        for _ in 0..2 {
            self.catch_up(true)?;
            if !self.log.wipe_other()? {
                return Ok(false);
            }
        }
        // Whoever closes the brain doesn't wait for this. It begins again at the next start.
        let turn = || {
            if *self.closing.lock().unwrap() {
                return Err(Error::Refused("the brain is closing".into()));
            }
            self.log.turn(false)
        };
        let done = self.store.scrub(wait, turn, |n| self.taken(n));
        let done = done.inspect_err(|e| {
            if !matches!(e, Error::Refused(_)) {
                self.stopped.store(true, SeqCst);
            }
        })?;
        if let Some(n) = purges.filter(|_| done) {
            self.store.finished_purges(n)?;
        }
        Ok(done)
    }

    fn keep_up(&self, every: Duration) {
        let mut closing = self.closing.lock().unwrap();
        while !*closing {
            drop(closing);
            // An error stops the saves as well, and those say so.
            let _ = self.checkpoint();
            if self.store.has_unfinished_purges() {
                let _ = self.finish_purges(READS);
            }
            closing = self.closing.lock().unwrap();
            if !*closing {
                closing = self.wake.wait_timeout(closing, every).unwrap().0;
            }
        }
    }
}
