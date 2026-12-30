//! The folders of a source that `gbrain.yml` keeps out of Git (`storage.db_only`). The file is read for every save and before every commit, so a change of it
//! counts at once, wherever it comes from.

use crate::work::{moved_id, seconds};
use crate::{Inner, Source, itself};
use gbrain_git::{Base, Bytes, File, Save};
use gbrain_pages::storage::{DbOnly, NAME};
use gbrain_records::files::OnDisk;
use gbrain_records::rows::Saving;
use gbrain_records::store::Result;
use std::io::ErrorKind;
use std::path::Path;

pub(crate) struct Folders {
    /// Each with the source's own folder there: its own file's, and that of the whole checkout.
    all: Vec<(String, DbOnly)>,
    why_not: Option<String>,
}
impl Folders {
    pub fn has(&self, path: &str) -> bool {
        self.all.iter().any(|(there, folders)| folders.has(&format!("{there}{path}")))
    }
    /// Whether what this file says from now on stays out of Git. One that only gets another name goes along with it.
    pub fn keeps(&self, f: &File) -> bool {
        f.bytes.is_some() && f.from.is_none() && self.has(&f.path)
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
        Ok(text) => DbOnly::read(&String::from_utf8_lossy(&text)).map(Some).map_err(|why| format!("{}: {why}", folder.display())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{}: {e}", at.display())),
    }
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
    /// Saves that would go to Git now although their folder is kept out of it by now stay here. Whether there were any.
    pub(crate) fn keep_out(&self, ready: &[Save], folders: &Folders) -> Result<bool> {
        let mut any = false;
        for save in ready {
            let paths: Vec<String> = save.files.iter().filter(|f| folders.keeps(f)).map(|f| f.path.clone()).collect();
            if !paths.is_empty() {
                self.engine.keep_out(&save.id, &paths)?;
                any = true;
            }
        }
        Ok(any)
    }
    /// Somebody took files out of Git because their folder is kept out of it. That takes no page away: it says from now on what it said there.
    pub(crate) fn keep_untracked(&self, s: &Source, at: &str, to: &str, files: &[OnDisk]) -> Result<()> {
        let (source, folders) = (&s.place.source, s.kept_out());
        for f in files.iter().filter(|f| f.bytes.is_none() && folders.has(&f.path)) {
            if files.iter().any(|new| new.from.as_ref() == Some(&f.path)) {
                continue;
            }
            let Some(slug) = self.pages.slug(&f.path) else { continue };
            let v = self.engine.store.snapshot()?;
            let page = v.unchecked().page_from(source, &slug, &f.path)?;
            let Some((_, page)) = page.filter(|p| p.1.deleted_at.is_none() && p.1.waits == 0 && p.1.path == f.path) else { continue };
            let Some(text) = s.repo.read_all(at, std::slice::from_ref(&f.path))?.remove(0) else { continue };
            let file = File { path: f.path.clone(), bytes: Some(Bytes(text)), base: Base::Nothing, from: None };
            let save = Save {
                id: moved_id("untracked", at, to, &[source, &f.path]),
                files: vec![file],
                who: itself(),
                with: String::new(),
                why: format!("{} was taken out of Git in {to}, and its folder is kept out of it", f.path),
                at: seconds(),
                settles: Vec::new(),
                asked: String::new(),
            };
            let paths = vec![f.path.clone()];
            let private = if page.is_private() { paths.clone() } else { Vec::new() };
            self.keep(Saving { private, beside: paths, ..Saving::new(source, save) })?;
        }
        Ok(())
    }
}
