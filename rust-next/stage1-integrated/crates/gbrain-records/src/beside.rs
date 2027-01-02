//! Everything that a brain following Git has and Git doesn't, in one small file beside the store: the saves that wait, who is in, and what may never
//! come back. Git and this file are enough to make the brain again.
//!
//! The log is used again only once this file has all that is in it. So a crash leaves the old file and a whole log, or the new file.

use crate::disk::{Io, open_private};
use crate::files::Head;
use crate::rows::{Member, OtherNames, PrivateTexts, Saving, Settings, Source};
use crate::store::{self, Error, Result, STORE, Store, hex, refuse};
use gbrain_git::{Base, Bytes, File, InGit};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::ffi::OsString;
use std::fs::OpenOptions;
use std::ops::{Deref, DerefMut};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::{Arc, Mutex};

pub const NAME: &str = "not-in-git";
/// In the folder of a brain that was made from a copy: a name that no other one has. Another brain can go on from the same copy, or be the one that made
/// it. By its number each of them is the same brain, and this tells whose a later copy is.
pub const RESTORED_AS: &str = "restored-as";
/// Empty for a brain that was never made from a copy.
pub(crate) fn restored_as(dir: &Path) -> Result<String> {
    match std::fs::read_to_string(dir.join(RESTORED_AS)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        name => Ok(name?),
    }
}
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
///
/// Every private page of a source with a folder waits here for good, so there can be hundreds of thousands. Which of them stay out of Git is asked with
/// every read and in every round, so it's worked out once and forgotten with the next change.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(transparent)]
pub struct AllWaiting {
    all: BTreeMap<u64, Waiting>,
    #[serde(skip)]
    known: Mutex<BTreeMap<String, Known>>,
}
/// Of one source.
#[derive(Clone, Debug, Default)]
struct Known {
    private: Option<Arc<BTreeSet<u64>>>,
    beside: Option<Arc<BTreeSet<u64>>>,
    gone: Option<Arc<Vec<Gone>>>,
}
impl AllWaiting {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn into_values(self) -> impl Iterator<Item = Waiting> {
        self.all.into_values()
    }
    fn known(&self, source: &str) -> Known {
        self.known.lock().unwrap().get(source).cloned().unwrap_or_default()
    }
    fn knows(&self, source: &str, what: impl FnOnce(&mut Known)) {
        what(self.known.lock().unwrap().entry(source.into()).or_default());
    }
}
impl Clone for AllWaiting {
    fn clone(&self) -> Self {
        let all = self.all.clone();
        Self { all, ..Self::default() }
    }
}
impl IntoIterator for AllWaiting {
    type Item = (u64, Waiting);
    type IntoIter = std::collections::btree_map::IntoIter<u64, Waiting>;
    fn into_iter(self) -> Self::IntoIter {
        self.all.into_iter()
    }
}
impl Deref for AllWaiting {
    type Target = BTreeMap<u64, Waiting>;
    fn deref(&self) -> &Self::Target {
        &self.all
    }
}
impl DerefMut for AllWaiting {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.known.get_mut().unwrap().clear();
        &mut self.all
    }
}

/// Its files, by their names before it and after it.
pub fn paths(s: &Saving) -> impl Iterator<Item = &String> {
    s.save
        .files
        .iter()
        .flat_map(|f| std::iter::once(&f.path).chain(&f.from))
}
/// Those of this source that stay out of Git because of a private page: they have its text, or are about a file that one of those is about as well.
/// One that is held goes nowhere, and keeps nothing else back.
pub fn private(all: &AllWaiting, source: &str) -> Arc<BTreeSet<u64>> {
    if let Some(known) = all.known(source).private {
        return known;
    }
    let out = Arc::new(work_out(all, source, true));
    all.knows(source, |k| k.private = Some(out.clone()));
    out
}
/// Those of this source that Git doesn't get. `go`: the sources whose private pages go there too, but not what their folders keep out of it.
pub fn kept_out(all: &AllWaiting, source: &str, go: &BTreeSet<String>) -> Arc<BTreeSet<u64>> {
    if !go.contains(source) {
        return private(all, source);
    }
    if let Some(known) = all.known(source).beside {
        return known;
    }
    let out = Arc::new(work_out(all, source, false));
    all.knows(source, |k| k.beside = Some(out.clone()));
    out
}
fn work_out(all: &AllWaiting, source: &str, also_private: bool) -> BTreeSet<u64> {
    let ours = || {
        let all = all.iter().filter(|(_, w)| w.held.is_none());
        all.filter(|(_, w)| w.saving.source == source)
    };
    let mut files: BTreeSet<&String> = ours()
        .flat_map(|(_, w)| w.saving.private.iter().filter(|_| also_private).chain(&w.saving.beside))
        .collect();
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

/// A file that a private save has taken away.
#[derive(Clone, Debug)]
pub struct Gone {
    pub path: String,
    /// The save that did it.
    pub by: String,
    /// What it said, if that is nowhere else.
    pub said: Option<Bytes>,
}
/// Those of this source that no later save is about.
pub fn gone(all: &AllWaiting, source: &str) -> Arc<Vec<Gone>> {
    if let Some(known) = all.known(source).gone {
        return known;
    }
    let out = Arc::new(work_out_gone(all, source));
    all.knows(source, |k| k.gone = Some(out.clone()));
    out
}
fn work_out_gone(all: &AllWaiting, source: &str) -> Vec<Gone> {
    let private = private(all, source);
    let (mut seen, mut out) = (BTreeSet::new(), Vec::new());
    let ours = all.iter().rev().filter(|(_, w)| w.held.is_none());
    for (n, w) in ours.filter(|(_, w)| w.saving.source == source) {
        for f in &w.saving.save.files {
            let mut takes = |path: &String, said| {
                if seen.insert(path.clone()) && private.contains(n) {
                    out.push(Gone {
                        path: path.clone(),
                        by: w.saving.save.id.clone(),
                        said,
                    });
                }
            };
            if let Some(from) = f.from.as_ref().filter(|p| **p != f.path) {
                takes(from, None);
            }
            match &f.base {
                _ if f.bytes.is_some() || w.saving.purges.contains(&f.path) => {
                    seen.insert(f.path.clone());
                }
                // Otherwise the page is in another source.
                Base::Bytes(b) if w.saving.after.is_empty() => takes(&f.path, Some(b.clone())),
                _ => takes(&f.path, None),
            }
        }
    }
    out
}
/// This save isn't about these files any more, and still answers to what was asked. If it moved one to another name or from one, it says what became of
/// that. `stays_out`: it was kept out of Git, maybe only because of a later save, so the other name still is.
fn leave_out(s: &mut Saving, stays_out: bool, goes: &dyn Fn(&String) -> bool) {
    s.save.asked = s.save.asked();
    for f in std::mem::take(&mut s.save.files) {
        let other = f.from.clone().filter(|from| !goes(from));
        s.save.files.extend(match (goes(&f.path), other) {
            (true, None) => None,
            (true, Some(from)) => {
                if stays_out {
                    s.private.push(from.clone());
                }
                Some(File {
                    path: from,
                    bytes: None,
                    from: None,
                    base: f.base,
                })
            }
            (false, None) if f.from.is_some() => Some(File {
                base: Base::Nothing,
                from: None,
                ..f
            }),
            (false, _) => Some(f),
        });
    }
    s.private.retain(|p| !goes(p));
    s.beside.retain(|p| !goes(p));
}
/// The saves up to `by` aren't about this file any more.
fn free(all: &mut AllWaiting, source: &str, path: &str, by: &str) {
    let is_it = |w: &Waiting| w.saving.source == source && w.saving.save.id == by;
    let Some(last) = all.iter().find(|(_, w)| is_it(w)).map(|(n, _)| *n) else {
        return;
    };
    let out = private(all, source);
    for (n, w) in all.range_mut(..=last) {
        if w.held.is_some() || w.saving.source != source || paths(&w.saving).all(|p| p != path) {
            continue;
        }
        let s = Arc::make_mut(&mut w.saving);
        leave_out(s, out.contains(n), &|p| p == path);
        s.opens.retain(|p| p != path);
    }
}

/// The files that saves have opened which Git doesn't have: what Git says there is still private.
pub fn opens(all: &AllWaiting, source: &str) -> BTreeSet<String> {
    let ours = all.values().filter(|w| w.saving.source == source);
    // Otherwise the page is in another source, and its name stays as it was.
    let ours = ours.filter(|w| w.saving.after.is_empty());
    ours.flat_map(|w| &w.saving.opens).cloned().collect()
}

/// Whether a commit that names this save is the one it's in, if it waits: in its own source, and with what it asks for. Another machine can use the same
/// name for something else, and one repository can be a copy of another's.
pub fn can_land(all: &AllWaiting, source: &str, i: &InGit) -> bool {
    let it = all.values().find(|w| w.saving.save.id == i.id);
    it.is_none_or(|w| is_it(&w.saving, source, i))
}
fn is_it(s: &Saving, source: &str, i: &InGit) -> bool {
    s.source == source && s.save.asked() == i.asked
}
/// Whether the page this one takes away isn't in its new source's Git yet and will be. `go`: the sources whose private pages go to Git too. If it stays
/// out because it's private, nothing has to be waited for.
pub fn goes_later(all: &AllWaiting, s: &Saving, go: &BTreeSet<String>) -> bool {
    let first = all.iter().find(|(_, w)| w.saving.save.id == s.after);
    first.is_some_and(|(n, w)| !kept_out(all, &w.saving.source, go).contains(n))
}
/// Leaves only those of a commit that can land. See `can_land`.
pub fn keep_what_can_land(all: &AllWaiting, source: &str, saves: &mut Vec<InGit>) {
    let waits = all.values().map(|w| (&w.saving.save.id, &w.saving));
    let waits: HashMap<&String, &Arc<Saving>> = waits.collect();
    saves.retain(|i| waits.get(&i.id).is_none_or(|s| is_it(s, source, i)));
}
/// The files that Git has only because the save that takes them away still waits, each with what it says.
pub(crate) fn left_in_git<'a>(all: &'a AllWaiting, h: &Head) -> HashSet<(&'a str, &'a [u8])> {
    let landed: HashSet<&String> = h.saves.iter().map(|i| &i.id).collect();
    let ours = all.values().filter(|w| {
        let s = &w.saving;
        let waits = w.held.is_none() && !s.after.is_empty() && s.source == h.source;
        waits && !landed.contains(&s.save.id)
    });
    let files = ours.flat_map(|w| &w.saving.save.files);
    files
        .filter_map(|g| match &g.base {
            Base::Bytes(b) => Some((g.path.as_str(), b.0.as_slice())),
            _ => None,
        })
        .collect()
}

/// What one more save does to those before it.
pub(crate) fn took(all: &mut AllWaiting, lsn: u64, at: u64, s: Saving) {
    all.retain(|_, w| !s.save.settles.contains(&w.saving.save.id));
    let was_in = all.len();
    let is_about = |w: &Waiting| {
        let ours = w.saving.source == s.source;
        ours && paths(&w.saving).any(|p| s.purges.contains(p) || s.opens.contains(p))
    };
    let out = if all.values().any(is_about) {
        private(all, &s.source)
    } else {
        Arc::default()
    };
    for (n, w) in all.iter_mut().filter(|(_, w)| w.saving.source == s.source) {
        // One that is held waits for somebody to settle it, and this one doesn't have what it says.
        let is_held = w.held.is_some();
        let goes = |p: &String| s.purges.contains(p) || !is_held && s.opens.contains(p);
        let is_done = |p: &String| s.purges.contains(p) || s.opens.contains(p);
        if is_held && w.saving.opens.iter().any(is_done) {
            Arc::make_mut(&mut w.saving).opens.retain(|p| !is_done(p));
        }
        if paths(&w.saving).any(goes) {
            leave_out(Arc::make_mut(&mut w.saving), out.contains(n), &goes);
        }
    }
    for (path, by) in &s.frees {
        free(all, &s.source, path, by);
    }
    if let Some(w) = all.values_mut().find(|w| !s.apart_from.is_empty() && w.saving.source == s.source && w.saving.save.id == s.apart_from) {
        leave_out(Arc::make_mut(&mut w.saving), false, &|p| s.private.contains(p) || s.beside.contains(p));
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
    /// The format of the store it was beside. An older program that finds this file alone mustn't make its own store from it.
    #[serde(default)]
    store: u64,
    brain: String,
    salt: [u8; 32],
    /// The newest change it knows of.
    pub applied: u64,
    pub settings: Settings,
    pub members: Vec<Member>,
    pub sources: Vec<Source>,
    /// Keyed hashes of what was purged or withdrawn.
    pub refused: Vec<Vec<u8>>,
    /// The names that pages had before.
    #[serde(default)]
    pub names: Vec<OtherNames>,
    #[serde(default)]
    pub private_texts: Vec<PrivateTexts>,
    pub waiting: AllWaiting,
    /// Of a copy: `restored_as` of the brain that made it.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub line: String,
    /// Of a new brain that isn't whole yet, so there is nothing of it to lose.
    #[serde(default)]
    pub begun: bool,
}

impl Beside {
    pub fn new(brain: u128, salt: [u8; 32]) -> Self {
        Self {
            format: FORMAT,
            store: store::FORMAT,
            brain: format!("{brain:032x}"),
            salt,
            applied: 1,
            settings: Settings::default(),
            members: Vec::new(),
            sources: Vec::new(),
            refused: Vec::new(),
            names: Vec::new(),
            private_texts: Vec::new(),
            waiting: AllWaiting::new(),
            line: String::new(),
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
            names: r.other_names()?,
            private_texts: r.children(STORE)?.into_iter().map(|t| t.1).collect(),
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
        let new = to.with_extension("new");
        self.write_to(&open_private(&new)?, io)?;
        Ok(io.put_in_place(&new, to)?)
    }
    /// The same in a folder with other files, which all stay as they are.
    pub fn write_new(&self, to: &Path, io: &Io) -> Result<()> {
        let mut name = OsString::from(".");
        name.push(to.file_name().unwrap_or_default());
        name.push(format!(".{}", hex(&store::random::<16>()?)));
        let new = to.with_file_name(name);
        let file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&new)?;
        let done = self.write_to(&file, io).and_then(|()| Ok(io.put_in_place(&new, to)?));
        done.inspect_err(|_| {
            let _ = std::fs::remove_file(&new);
        })
    }
    fn write_to(&self, file: &std::fs::File, io: &Io) -> Result<()> {
        let mut all = serde_json::to_vec(self)?;
        all.push(b'\n');
        all.extend(hex(&Sha256::digest(&all)).into_bytes());
        io.resize(file, 0)?;
        io.write(file, 0, &all)?;
        Ok(io.sync_all(file)?)
    }
    pub fn read(from: &Path) -> Result<Option<Self>> {
        let all = match std::fs::read(from) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            all => all?,
        };
        let (what, sum) = all.split_at(all.len().saturating_sub(64));
        // It has the text of every private page, so it can be long. What was read of it counts only once the sum is right.
        let (is_right, read) = std::thread::scope(|s| {
            let sum_of = s.spawn(|| hex(&Sha256::digest(what)).as_bytes() == sum);
            let read = serde_json::from_slice::<Self>(what);
            (sum_of.join().expect("a sum"), read)
        });
        if !is_right {
            return refuse(format!("{NAME}_damaged: {} can't be read", from.display()));
        }
        // The rest can have another shape there.
        #[derive(Deserialize)]
        struct Made {
            format: u64,
            #[serde(default)]
            store: u64,
        }
        let made = match &read {
            Ok(b) => Made { format: b.format, store: b.store },
            Err(_) => serde_json::from_slice(what)?,
        };
        if made.format != FORMAT || made.store > store::FORMAT {
            return refuse(format!(
                "brain_newer: a newer version of GBrain wrote {}. Nothing was changed. Open the brain with that version or a later one",
                from.display()
            ));
        }
        Ok(Some(read?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn save(id: &str, path: &str, is_private: bool) -> Waiting {
        let file = File { path: path.into(), bytes: Some(Bytes(Vec::new())), base: Base::Nothing, from: None };
        let private = if is_private { vec![path.to_string()] } else { Vec::new() };
        let who = gbrain_git::Who { name: "alice-example".into(), email: String::new() };
        let save = gbrain_git::Save {
            id: id.into(),
            files: vec![file],
            who,
            with: String::new(),
            why: String::new(),
            at: 0,
            settles: Vec::new(),
            asked: String::new(),
        };
        let saving = Arc::new(Saving { private, ..Saving::new("s", save) });
        Waiting { at: 0, held: None, saving }
    }

    #[test]
    fn what_stays_out_of_git_is_worked_out_again_after_each_change_and_only_then() {
        let mut all = AllWaiting::new();
        all.insert(1, save("a", "a.md", true));
        all.insert(2, save("b", "b.md", false));
        let first = private(&all, "s");
        assert_eq!(*first, BTreeSet::from([1]));
        assert!(Arc::ptr_eq(&first, &private(&all, "s")));
        assert!(private(&all, "other").is_empty());
        all.insert(3, save("c", "b.md", true));
        assert_eq!(*private(&all, "s"), BTreeSet::from([1, 2, 3]));
        all.get_mut(&3).unwrap().held = Some(Held::Conflict);
        assert_eq!(*private(&all, "s"), BTreeSet::from([1]));
        all.retain(|n, _| *n == 2);
        assert!(private(&all, "s").is_empty());
        assert!(gone(&all, "s").is_empty());
    }
}
