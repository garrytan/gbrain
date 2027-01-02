//! The folders of a source that `gbrain.yml` keeps out of Git (`storage.db_only`). The file is read for every save and before every commit, so a change of it
//! counts at once, wherever it comes from.

use crate::work::{moved_id, seconds};
use crate::{Inner, Source, files_of, itself, newest_save};
use gbrain_git::{Base, Bytes, File, InGit, Save};
use gbrain_pages::storage::{DbOnly, NAME};
use gbrain_records::beside;
use gbrain_records::rows::Saving;
use gbrain_records::store::Result;
use gbrain_records::withdrawals::FOLDER;
use std::collections::{BTreeMap, BTreeSet};
use std::io::ErrorKind;
use std::path::Path;
use std::time::Duration;

const AT_ONCE: usize = 500;
const BYTES_AT_ONCE: usize = 4 << 20;

pub(crate) struct Folders {
    /// Each with the source's own folder there: its own file's, and that of the whole checkout.
    all: Vec<(String, DbOnly)>,
    why_not: Option<String>,
}
impl Folders {
    pub fn has(&self, path: &str) -> bool {
        self.all.iter().any(|(there, folders)| folders.has(&format!("{there}{path}")))
    }
    /// Whether what this file says from now on stays out of Git. If it gets its name only now, Git keeps the older one as it is.
    pub fn keeps(&self, f: &File) -> bool {
        f.bytes.is_some() && self.has(&f.path)
    }
    /// Why nobody can tell which they are. Nothing goes to Git until somebody has put that right, because it couldn't be taken back.
    pub fn why_not(&self) -> Option<&str> {
        self.why_not.as_deref()
    }
}
/// `None` without such a file.
fn read(folder: &Path) -> std::result::Result<Option<DbOnly>, String> {
    let at = folder.join(NAME);
    match std::fs::read(&at) {
        // An editor can empty a file before it writes it.
        Ok(text) if text.trim_ascii().is_empty() && is_new(&at) => Err(format!("{} is empty since a moment ago", at.display())),
        Ok(text) => DbOnly::read(&String::from_utf8_lossy(&text)).map(Some).map_err(|why| format!("{}: {why}", folder.display())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{}: {e}", at.display())),
    }
}
fn is_new(file: &Path) -> bool {
    let changed = std::fs::metadata(file).and_then(|m| m.modified());
    // A disk elsewhere can have another clock.
    changed.is_ok_and(|at| at.elapsed().unwrap_or_else(|ahead| ahead.duration()) < Duration::from_secs(10))
}
impl Source {
    pub(crate) fn kept_out(&self) -> Folders {
        let (top, prefix) = self.repo.folder();
        let (mut all, mut why_not) = (Vec::new(), None);
        let own = read(&self.place.root);
        if !matches!(own, Ok(Some(_))) {
            all.push((String::new(), DbOnly::of(&self.place.stay_out)));
        }
        let whole = (!prefix.is_empty()).then(|| (prefix, read(top)));
        for (there, folders) in std::iter::once(("", own)).chain(whole) {
            match folders {
                Ok(folders) => all.extend(folders.map(|f| (there.to_string(), f))),
                Err(why) => why_not = Some(format!("db_only_unclear: {why}")),
            }
        }
        Folders { all, why_not }
    }
}
impl Inner {
    /// Saves that would go to Git although their folder is kept out of it by now stay here. `landed` are those that Git has already.
    pub(crate) fn keep_out(&self, s: &Source, folders: &Folders, landed: &[InGit]) -> Result<()> {
        let source = &s.place.source;
        let stay: Vec<(String, Vec<String>, bool)> = self.engine.look(|all| {
            let all = all.values().filter(|w| w.held.is_none() && w.saving.source == *source);
            let stay = all.map(|w| {
                let save = &w.saving.save;
                let files = save.files.iter().filter(|f| folders.keeps(f) && !w.saving.beside.contains(&f.path));
                (save.id.clone(), files.map(|f| f.path.clone()).collect(), save.files.iter().all(|f| folders.keeps(f)))
            });
            stay.filter(|(_, paths, _): &(_, Vec<_>, _)| !paths.is_empty()).collect()
        });
        // As it was before the first of them stays, which keeps back the others that are about the same page.
        let out = self.engine.look(|all| beside::kept_out(all, source, &self.for_private()));
        // Together as far as it goes: each time writes all that waits here once more, and a folder that is named can have thousands of saves.
        let mut whole = BTreeMap::new();
        for (id, paths, is_whole) in stay {
            if is_whole || landed.iter().any(|i| i.id == id) {
                whole.insert(id, paths);
                continue;
            }
            self.engine.keep_out(&std::mem::take(&mut whole))?;
            if !self.keep_apart(s, folders, &id, &out)? {
                whole.insert(id, paths);
            }
        }
        self.engine.keep_out(&whole)
    }
    /// A forget can have changed pages that go to Git and some in a folder that was named since. As if it had been named before: those get a save of their own, and Git
    /// hears of the rest. Whether that's so.
    fn keep_apart(&self, s: &Source, folders: &Folders, id: &str, out: &BTreeSet<u64>) -> Result<bool> {
        let source = &s.place.source;
        let find = || self.engine.look(|all| all.values().find(|w| w.saving.save.id == id).filter(|w| w.held.is_none()).map(|w| w.saving.clone()));
        let Some(it) = find() else { return Ok(true) };
        let _locks = self.lock(files_of(source, &it.save));
        let Some(it) = find() else { return Ok(true) };
        let is_plain = [&it.private, &it.beside, &it.opens, &it.purges].iter().all(|l| l.is_empty()) && it.after.is_empty() && it.moved_from.is_none() && it.loose.is_none();
        let (kept, rest): (Vec<&File>, Vec<&File>) = it.save.files.iter().partition(|f| folders.keeps(f));
        let is_moved = |f: &&File| f.from.as_ref().is_some_and(|from| *from != f.path);
        if !is_plain || rest.iter().any(is_moved) || kept.iter().any(|f| f.from.is_some()) || self.for_private().contains(source) {
            return Ok(false);
        }
        let beside: Vec<String> = kept.iter().map(|f| f.path.clone()).collect();
        let (at, mut private) = (self.followed(source)?, Vec::new());
        for f in rest.iter().filter(|f| f.path.starts_with(FOLDER)) {
            let w = f.bytes.as_ref().and_then(|b| self.pages.withdrawal(source, &f.path, &b.0)?.ok());
            if w.map_or(Ok(false), |w| self.is_secret(s, &it, at.as_deref(), &w, &beside, out))? {
                private.push(f.path.clone());
            }
        }
        if rest.iter().all(|f| private.contains(&f.path)) {
            return Ok(false);
        }
        let stays_here = |f: &&File| beside.contains(&f.path) || private.contains(&f.path);
        // A later save can have a newer text of it, and stays here by itself.
        let is_newest = |f: &&File| self.engine.look(|all| newest_save(all, source, &f.path).is_none_or(|n| n.1.saving.save.id == id));
        let save = Save {
            id: format!("{id}:private"),
            files: it.save.files.iter().filter(stays_here).filter(is_newest).cloned().collect(),
            settles: Vec::new(),
            ..it.save.clone()
        };
        self.keep(Saving { private, beside, apart_from: id.into(), ..Saving::new(source, save) })?;
        Ok(true)
    }
    /// Files are gone from Git, and their folder is kept out of it. That takes no page away: each says from now on what it said there. In a few big
    /// saves, because there can be tens of thousands.
    pub(crate) fn keep_untracked(&self, s: &Source, folders: &Folders, at: &str, to: &str, gone: impl Iterator<Item = String>) -> Result<()> {
        let source = &s.place.source;
        let v = self.engine.store.snapshot()?;
        let mut pages = Vec::new();
        let gone: Vec<String> = gone.filter(|path| folders.has(path)).collect();
        // What a save took away is gone, also if it came from another brain with a merge.
        let taken = if gone.is_empty() { BTreeSet::new() } else { s.repo.taken_by_saves(at, to)? };
        for path in gone.into_iter().filter(|path| !taken.contains(path)) {
            let Some(slug) = self.pages.slug(&path) else { continue };
            let page = v.unchecked().page_from(source, &slug, &path)?;
            if let Some((_, page)) = page.filter(|p| p.1.deleted_at.is_none() && p.1.waits == 0 && p.1.path == path) {
                pages.push((path, page.is_private()));
            }
        }
        for some in pages.chunks(AT_ONCE) {
            let paths: Vec<String> = some.iter().map(|p| p.0.clone()).collect();
            let mut texts = some.iter().zip(s.repo.read_all(at, &paths)?).peekable();
            while texts.peek().is_some() {
                let (mut files, mut private, mut bytes) = (Vec::new(), Vec::new(), 0);
                while let Some(((path, is_private), text)) = texts.next_if(|_| bytes < BYTES_AT_ONCE) {
                    // What can't be read has no page to say it.
                    let Some(text) = text.filter(|t| self.pages.read(source, path, t).is_ok_and(|t| t.is_some())) else { continue };
                    bytes += text.len();
                    private.extend(is_private.then(|| path.clone()));
                    files.push(File { path: path.clone(), bytes: Some(Bytes(text)), base: Base::Nothing, from: None });
                }
                let Some(first) = files.first() else { continue };
                let save = Save {
                    id: moved_id("untracked", at, to, &[source, &first.path]),
                    who: itself(),
                    with: String::new(),
                    why: format!("Taken out of Git in {to}, and its folder is kept out of it"),
                    at: seconds(),
                    settles: Vec::new(),
                    asked: String::new(),
                    files,
                };
                let beside = save.files.iter().map(|f| f.path.clone()).collect();
                self.keep(Saving { private, beside, ..Saving::new(source, save) })?;
            }
        }
        Ok(())
    }
    /// Files that somebody gave another name in Git, which has an older text than the brain. That one stays where it was saved, and the file is another page:
    /// these, with their new names.
    pub(crate) fn stay_where_saved(&self, s: &Source, moved: &[(String, String)]) -> BTreeSet<String> {
        let (source, go) = (&s.place.source, self.for_private());
        self.engine.look(|all| {
            let out = beside::kept_out(all, source, &go);
            let stays = |from: &String| {
                let newest = newest_save(all, source, from).filter(|n| out.contains(&n.0));
                newest.is_some_and(|(_, w, now)| now.is_some() && w.saving.beside.contains(from) && (!w.saving.private.contains(from) || go.contains(source)))
            };
            moved.iter().filter(|(from, _)| stays(from)).map(|(_, to)| to.clone()).collect()
        })
    }
}
