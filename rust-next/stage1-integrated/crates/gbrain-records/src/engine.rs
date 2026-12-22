//! The log in front of the store. A save is confirmed once the log has it on disk; the store's own files catch up at the next checkpoint.

use crate::rows::{Change, Link};
use crate::store::{Error, Result, Store, json};
use gbrain_contract::{Lsn, WalOp};
use gbrain_wal::fs::OsDurableFs;
use gbrain_wal::{WalConfig, WalEngine};
use redb::Durability;
use serde_json::Value;
use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Condvar, Mutex};

const MOST_IN_A_GROUP: usize = 256;

type Answer = Arc<Mutex<Option<Result<Value>>>>;
struct Waiting {
    change: Change,
    request: Option<String>,
    answer: Answer,
}
#[derive(Default)]
struct Queue {
    waiting: VecDeque<Waiting>,
    saving: bool,
}

pub struct Engine {
    pub store: Store,
    pub wal: Arc<WalEngine>,
    queue: Mutex<Queue>,
    saved: Condvar,
    checkpointing: Mutex<()>,
    /// The newest log record whose changes readers can see.
    logged: AtomicU64,
    /// Set when a disk error leaves it unknown whether a save landed. Only a restart, which reads the log, can tell.
    stopped: AtomicBool,
}

impl Engine {
    pub fn open(dir: &Path, cache_bytes: usize) -> Result<Self> {
        Self::with(dir, Store::open(dir, cache_bytes)?, WalConfig::default())
    }

    pub fn with(dir: &Path, store: Store, log: WalConfig) -> Result<Self> {
        let (wal, log) = WalEngine::open_or_create(
            Arc::new(OsDurableFs::new(dir)?),
            log,
            store.id().to_be_bytes(),
        )?;
        let e = Self {
            store,
            wal,
            queue: Mutex::default(),
            saved: Condvar::new(),
            checkpointing: Mutex::default(),
            logged: AtomicU64::new(0),
            stopped: AtomicBool::new(false),
        };
        for (lsn, op) in &log.recovered_ops {
            let WalOp::V355Mutation { payload_json, .. } = op else {
                continue;
            };
            e.store.write(Durability::None, |w| {
                let changes: Option<Vec<(Option<String>, Change)>> =
                    e.store.unseal_log(payload_json, w.applied()?)?;
                for (request, change) in changes.iter().flatten() {
                    let n = w.applied()? + 1;
                    w.apply(change, n, request.as_deref())?;
                    w.count("applied", n)?;
                }
                Ok(())
            })?;
            e.logged.store(lsn.get(), SeqCst);
        }
        if !e.store.pending_erases()?.is_empty() {
            e.finish_purge()?;
        }
        e.store.update_copies()?;
        Ok(e)
    }

    /// Returns once the change is on disk in the log and readers can see it. A purge also says whether it is finished and which copies of the
    /// keys it couldn't reach; asked again, it answers as things are then.
    pub fn commit(&self, change: &Change, request: Option<&str>) -> Result<Value> {
        let mut answer = self.log(change, request)?;
        if change.is_purge() {
            self.store.update_copies()?;
            let left = self.store.unfinished_copies()?;
            answer["finished"] = left.is_empty().into();
            answer["copies_not_updated"] = left.into();
        }
        Ok(answer)
    }

    /// Saves that arrive while another is being written go together as one write.
    fn log(&self, change: &Change, request: Option<&str>) -> Result<Value> {
        // In the shape the log gives it. Found out later, it would stop the brain, not only this save.
        json(&[(request, change)])?;
        self.warm(change)?;
        let answer = Answer::default();
        let mut queue = self.queue.lock().unwrap();
        queue.waiting.push_back(Waiting {
            change: change.clone(),
            request: request.map(Into::into),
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
                    Err(e) => Err(Error::Storage(format!("outcome unknown, restart: {e:?}"))),
                });
            }
            queue = self.queue.lock().unwrap();
            queue.saving = false;
            self.saved.notify_all();
        }
    }

    /// Reads what the save will need, on the caller's own thread, so disk reads happen side by side and not one by one behind the lock.
    fn warm(&self, change: &Change) -> Result<()> {
        let change = if let Change::By { change, .. } = change {
            change
        } else {
            change
        };
        if let Change::PutPage { page, links, .. } = change {
            let v = self.store.snapshot()?;
            for (slug, _) in links {
                v.unchecked().page_at(&page.source, slug)?;
            }
            v.unchecked().is_purged(&page.source, &page.content_hash)?;
            if let Some(id) = v.unchecked().page_at(&page.source, &page.slug)? {
                v.unchecked().children::<Link>(id)?;
            }
        }
        Ok(())
    }

    fn save(&self, group: &[Waiting]) -> Result<Vec<std::result::Result<Value, String>>> {
        if self.stopped.load(SeqCst) {
            return Err(Error::Storage("stopped after a disk error".into()));
        }
        let (answers, lsn, purge) = self.store.write(Durability::None, |w| {
            let (mut answers, mut new, mut last, mut purge) =
                (Vec::new(), Vec::new(), w.applied()?, false);
            for Waiting {
                change, request, ..
            } in group
            {
                let answer = match request
                    .as_ref()
                    .map_or(Ok(None), |id| w.answered(id, change))
                {
                    Ok(Some(done)) => Ok(done),
                    Ok(None) => w.apply(change, last + 1, request.as_deref()).inspect(|_| {
                        last += 1;
                        new.push((request, change));
                        purge |= change.is_purge();
                    }),
                    Err(e) => Err(e),
                };
                answers.push(match answer {
                    Ok(v) => Ok(v),
                    Err(Error::Refused(why)) => Err(why),
                    Err(e) => return Err(e),
                });
            }
            if new.is_empty() {
                return Ok((answers, None, false));
            }
            w.count("applied", last)?;
            // Readers see nothing of this transaction until the log has it.
            let receipt = self.wal.commit_op(WalOp::V355Mutation {
                request_id: None,
                payload_json: self.store.seal_log(last, &new)?,
            })?;
            Ok((answers, Some(receipt.lsn.get()), purge))
        })?;
        if let Some(lsn) = lsn {
            self.logged.store(lsn, SeqCst);
        }
        if purge {
            self.finish_purge()?;
        }
        Ok(answers)
    }

    pub fn checkpoint(&self) -> Result<u64> {
        let applied = self.save_rows()?;
        self.store.update_copies()?;
        Ok(applied)
    }
    fn save_rows(&self) -> Result<u64> {
        let _one = self.checkpointing.lock().unwrap();
        let lsn = Lsn(self.logged.load(SeqCst));
        let applied = self.store.checkpoint()?;
        if self.stopped.load(SeqCst) {
            return Err(Error::Storage("stopped after a disk error".into()));
        }
        if lsn > self.wal.checkpoint_lsn() {
            self.wal.mark_checkpointed(lsn, 0)?;
        }
        Ok(applied)
    }

    /// Rows gone and durable, then the keys of the purged and of the log. No save runs meanwhile, so the log holds nothing the store lacks. Any step can be repeated.
    fn finish_purge(&self) -> Result<()> {
        self.save_rows()?;
        self.store.erase()?;
        self.store.erased()
    }
}
