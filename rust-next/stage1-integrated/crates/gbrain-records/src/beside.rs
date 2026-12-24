//! Everything that a brain following Git has and Git doesn't, in one small file beside the store: the saves that wait, who is in, and what may never
//! come back. Git and this file are enough to make the brain again.
//!
//! The log is used again only once this file has all that is in it. So a crash leaves the old file and a whole log, or the new file.

use crate::disk::{Io, open_private};
use crate::files::{Head, OnDisk};
use crate::rows::{Member, Saving, Settings, Source};
use crate::store::{Error, Result, STORE, Store, hex, refuse};
use gbrain_git::Base;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

pub const NAME: &str = "not-in-git";
const FORMAT: u64 = 1;

/// Why Git's version of a file stays, and not the save's.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Held {
    /// Somebody changed the same lines in Git.
    Conflict,
    /// Git had it, and somebody put back what was there before, perhaps from an editor that had the older text open.
    Undone,
}
impl Held {
    pub(crate) fn number(this: Option<Self>) -> u64 {
        this.map_or(0, |h| h as u64 + 1)
    }
    pub(crate) fn of(n: u64) -> Option<Self> {
        [None, Some(Self::Conflict), Some(Self::Undone)][usize::try_from(n).unwrap_or(0).min(2)]
    }
}

/// A save that Git doesn't have yet.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Waiting {
    /// When it was asked for.
    pub at: u64,
    /// It waits for a new save that settles it.
    pub held: Option<Held>,
    pub saving: Arc<Saving>,
}
/// By their numbers.
pub type AllWaiting = BTreeMap<u64, Waiting>;

/// Its files, by their names before it and after it.
pub fn paths(s: &Saving) -> impl Iterator<Item = &String> {
    s.save
        .files
        .iter()
        .flat_map(|f| std::iter::once(&f.path).chain(&f.from))
}
/// Those of this source that stay out of Git because of a private page: they have its text, or are about a file that one of those is about as well.
pub fn private(all: &AllWaiting, source: &str) -> BTreeSet<u64> {
    private_until(all, source, u64::MAX)
}
fn private_until(all: &AllWaiting, source: &str, last: u64) -> BTreeSet<u64> {
    let until = || all.iter().filter(move |(n, _)| **n <= last);
    let ours = || until().filter(|(_, w)| w.saving.source == source);
    let mut files: BTreeSet<&String> = ours().flat_map(|(_, w)| &w.saving.private).collect();
    let mut out = BTreeSet::new();
    loop {
        let before = out.len();
        for (n, w) in ours() {
            if !files.is_empty() && !out.contains(n) && paths(&w.saving).any(|p| files.contains(p))
            {
                files.extend(paths(&w.saving));
                out.insert(*n);
            }
        }
        if out.len() == before {
            return out;
        }
    }
}

/// Whether a commit that names this save can be the one it's in, if it waits: only in its own source, and not if it was private from the start. Somebody
/// else's commit can say any name, and one repository can be a copy of another's. `go`: the sources whose private pages go to Git too.
pub fn can_land(all: &AllWaiting, source: &str, id: &str, go: &BTreeSet<String>) -> bool {
    let it = all.iter().find(|(_, w)| w.saving.save.id == id);
    it.is_none_or(|(n, w)| {
        w.saving.source == source
            && (go.contains(source) || !private_until(all, source, *n).contains(n))
    })
}
/// Whether the page this one takes away isn't in its new source's Git yet and will be. `go`: the sources whose private pages go to Git too. If it stays
/// out because it's private, nothing has to be waited for.
pub fn goes_later(all: &AllWaiting, s: &Saving, go: &BTreeSet<String>) -> bool {
    let first = all.iter().find(|(_, w)| w.saving.save.id == s.after);
    first.is_some_and(|(n, w)| {
        let there = &w.saving.source;
        go.contains(there) || !private(all, there).contains(n)
    })
}
/// Whether Git has this file only because the save that takes it away still waits.
pub(crate) fn has_left(all: &AllWaiting, h: &Head, f: &OnDisk) -> bool {
    let ours = all.values().filter(|w| {
        let s = &w.saving;
        let waits = w.held.is_none() && !h.saves.iter().any(|i| i.id == s.save.id);
        waits && !s.after.is_empty() && s.source == h.source
    });
    let mut files = ours.flat_map(|w| &w.saving.save.files);
    files.any(|g| match (&g.base, &f.bytes) {
        (Base::Bytes(b), Some(now)) => g.path == f.path && b.0 == *now,
        _ => false,
    })
}

/// What one more save does to those before it.
pub(crate) fn took(all: &mut AllWaiting, lsn: u64, at: u64, s: Saving) {
    all.retain(|_, w| !s.save.settles.contains(&w.saving.save.id));
    let goes = |p: &String| s.purges.contains(p) || s.opens.contains(p);
    let was_in = all.len();
    for w in all.values_mut().filter(|w| w.saving.source == s.source) {
        if paths(&w.saving).any(goes) {
            let w = Arc::make_mut(&mut w.saving);
            w.save
                .files
                .retain(|f| !goes(&f.path) && !f.from.as_ref().is_some_and(goes));
            w.private.retain(|p| !goes(p));
        }
    }
    if was_in > 0 {
        all.retain(|_, w| !w.saving.save.files.is_empty());
    }
    if !s.save.files.is_empty() {
        let held = s.undone.then_some(Held::Undone);
        let saving = Arc::new(s);
        all.insert(lsn, Waiting { at, held, saving });
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Beside {
    format: u64,
    brain: String,
    salt: [u8; 32],
    /// The newest change it knows of.
    pub applied: u64,
    pub settings: Settings,
    pub members: Vec<Member>,
    pub sources: Vec<Source>,
    /// Keyed hashes of what was purged or withdrawn.
    pub refused: Vec<Vec<u8>>,
    pub waiting: AllWaiting,
    /// Of a new brain that isn't whole yet, so there is nothing of it to lose.
    #[serde(default)]
    pub begun: bool,
}

impl Beside {
    pub fn new(brain: u128, salt: [u8; 32]) -> Self {
        Self {
            format: FORMAT,
            brain: format!("{brain:032x}"),
            salt,
            applied: 1,
            settings: Settings::default(),
            members: Vec::new(),
            sources: Vec::new(),
            refused: Vec::new(),
            waiting: AllWaiting::new(),
            begun: false,
        }
    }
    /// `waiting` is looked at last, so none that the rest knows of is missing.
    pub fn of(store: &Store, waiting: impl FnOnce() -> AllWaiting) -> Result<Self> {
        let v = store.snapshot()?;
        let r = v.unchecked();
        let mut waiting = waiting();
        waiting.retain(|n, _| *n <= v.applied);
        Ok(Self {
            applied: v.applied,
            settings: r.get(STORE, 0)?.unwrap_or_default(),
            members: r.children(STORE)?.into_iter().map(|m| m.1).collect(),
            sources: r.children(STORE)?.into_iter().map(|s| s.1).collect(),
            refused: r.refused(0)?,
            waiting,
            ..Self::new(store.id(), *store.salt())
        })
    }
    pub fn brain(&self) -> Result<u128> {
        u128::from_str_radix(&self.brain, 16)
            .map_err(|_| Error::Storage(format!("{NAME} names no brain")))
    }
    pub fn salt(&self) -> [u8; 32] {
        self.salt
    }

    /// The one that was there stays until this one is whole.
    pub fn write(&self, to: &Path, io: &Io) -> Result<()> {
        let mut all = serde_json::to_vec(self)?;
        all.push(b'\n');
        all.extend(hex(&Sha256::digest(&all)).into_bytes());
        let new = to.with_extension("new");
        let file = open_private(&new)?;
        io.resize(&file, 0)?;
        io.write(&file, 0, &all)?;
        io.sync_all(&file)?;
        Ok(io.put_in_place(&new, to)?)
    }
    pub fn read(from: &Path) -> Result<Option<Self>> {
        let all = match std::fs::read(from) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            all => all?,
        };
        let (what, sum) = all.split_at(all.len().saturating_sub(64));
        if hex(&Sha256::digest(what)).as_bytes() != sum {
            return refuse(format!("{NAME}_damaged: {} can't be read", from.display()));
        }
        let it: Self = serde_json::from_slice(what)?;
        if it.format != FORMAT {
            return refuse(format!("{NAME}_newer: made by a newer version of GBrain"));
        }
        Ok(Some(it))
    }
}
