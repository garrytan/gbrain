//! The folders of a source that `gbrain.yml` keeps out of Git (`storage.db_only`). The file is read for every save and before every commit, so a change of it
//! counts at once, wherever it comes from.

use crate::work::{moved_id, seconds};
use crate::{Inner, Source, itself, newest_save};
use gbrain_git::{Base, Bytes, File, Save};
use gbrain_pages::storage::{DbOnly, NAME};
use gbrain_records::beside;
use gbrain_records::rows::Saving;
use gbrain_records::store::Result;
use std::collections::BTreeSet;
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
    /// Saves that would go to Git although their folder is kept out of it by now stay here.
    pub(crate) fn keep_out(&self, source: &str, folders: &Folders) -> Result<()> {
        let stay: Vec<(String, Vec<String>)> = self.engine.look(|all| {
            let all = all.values().filter(|w| w.held.is_none() && w.saving.source == source);
            let stay = all.map(|w| {
                let files = w.saving.save.files.iter().filter(|f| folders.keeps(f) && !w.saving.beside.contains(&f.path));
                (w.saving.save.id.clone(), files.map(|f| f.path.clone()).collect())
            });
            stay.filter(|(_, paths): &(_, Vec<_>)| !paths.is_empty()).collect()
        });
        stay.iter().try_for_each(|(id, paths)| self.engine.keep_out(id, paths))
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
