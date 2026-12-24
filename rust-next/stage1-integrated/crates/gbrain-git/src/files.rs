//! Changing files that a person may be editing.
//!
//! The new file and the one that is there swap places in one step. So whatever really was there is at hand afterwards, and if it isn't a version we
//! know, somebody saved it just then, and it goes back.

use crate::{Error, Result, Step, hash};
use rustix::fs::{CWD, RenameFlags, renameat_with};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// What each file is to be.
pub type Contents = BTreeMap<String, Option<Vec<u8>>>;

pub struct Files {
    /// The source's folder.
    pub root: PathBuf,
    /// Our own, inside Git's and on the same disk.
    pub own: PathBuf,
    pub step: Step,
}

pub fn sync_dir(dir: &Path) -> Result<()> {
    Ok(File::open(dir)?.sync_all()?)
}
/// A disk takes in several at once.
fn side_by_side<T: Sync>(all: &[T], one: impl Fn(&T) -> Result<()> + Sync) -> Result<()> {
    std::thread::scope(|s| {
        let part = all.len().div_ceil(8).max(1);
        let one = &one;
        let running: Vec<_> = all
            .chunks(part)
            .map(|some| s.spawn(move || some.iter().try_for_each(one)))
            .collect();
        running
            .into_iter()
            .try_for_each(|r| r.join().expect("doesn't panic"))
    })
}
/// Has the loose objects that somebody has written since then on the disk.
pub fn sync_objects(objects: &Path, since: SystemTime) -> Result<()> {
    let (mut files, mut dirs) = (Vec::new(), Vec::new());
    for dir in fs::read_dir(objects)? {
        let dir = dir?;
        if dir.file_name().len() != 2 {
            continue;
        }
        let had = files.len();
        for f in fs::read_dir(dir.path())? {
            let f = f?;
            // Somebody can be tidying up.
            if f.metadata().and_then(|m| m.modified()).is_ok_and(|m| m >= since) {
                files.push(f.path());
            }
        }
        if files.len() > had {
            dirs.push(dir.path());
        }
    }
    side_by_side(&files, |f| match File::open(f) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        f => Ok(f?.sync_all()?),
    })?;
    side_by_side(&dirs, |d| sync_dir(d))
}
/// A whole file, on disk when this returns.
pub fn write_new(at: &Path, bytes: &[u8]) -> Result<()> {
    let mut f = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(at)?;
    f.write_all(bytes)?;
    Ok(f.sync_all()?)
}
pub fn read(at: &Path) -> Result<Option<Vec<u8>>> {
    match fs::read(at) {
        Ok(b) => Ok(Some(b)),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(e.into()),
    }
}
fn mark(b: Option<&[u8]>) -> String {
    b.map_or("none".into(), hash)
}
fn swap(a: &Path, b: &Path, there: bool) -> Result<()> {
    let how = if there {
        RenameFlags::EXCHANGE
    } else {
        RenameFlags::NOREPLACE
    };
    renameat_with(CWD, a, CWD, b, how).map_err(|e| {
        let e = std::io::Error::from(e);
        match e.kind() {
            ErrorKind::NotFound | ErrorKind::AlreadyExists => Error::Moved(b.display().to_string()),
            _ => e.into(),
        }
    })
}

impl Files {
    fn aside(&self) -> PathBuf {
        self.own.join("aside")
    }

    /// Why nothing can be put at this path, if so. A link in the way could lead out of the source's folder.
    pub fn blocked(&self, path: &str) -> Result<Option<String>> {
        let mut at = self.root.clone();
        let mut parts = path.split('/').peekable();
        while let Some(p) = parts.next() {
            at.push(p);
            let kind = match fs::symlink_metadata(&at) {
                Ok(m) => m.file_type(),
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
                Err(e) => return Err(e.into()),
            };
            if parts.peek().is_some() && !kind.is_dir() {
                return Ok(Some(format!("{} is not a folder", at.display())));
            }
            if parts.peek().is_none() && !kind.is_file() {
                return Ok(Some(format!("{} is not a plain file", at.display())));
            }
        }
        Ok(None)
    }

    /// Puts these files in place of those that are there, or takes those away. Each of those has to be one of its `known` versions.
    pub fn put(
        &self,
        all: &Contents,
        known: &BTreeMap<String, Vec<Option<Vec<u8>>>>,
    ) -> Result<()> {
        let nanos = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let mut todo = Vec::new();
        for (n, (path, new)) in all.iter().enumerate() {
            let seen = read(&self.root.join(path))?;
            if seen == *new {
                continue;
            }
            if !known[path].contains(&seen) {
                return Err(Error::Moved(path.clone()));
            }
            let aside = self.aside().join(format!("{nanos}-{n}"));
            todo.push((aside, path, new, seen.is_some()));
        }
        if todo.is_empty() {
            return Ok(());
        }
        side_by_side(&todo, |(aside, path, new, _)| {
            let marks: Vec<String> = known[*path].iter().map(|k| mark(k.as_deref())).collect();
            let note = serde_json::to_vec(&(path, marks)).unwrap_or_default();
            write_new(&aside.with_extension("known"), &note)?;
            if let Some(new) = new {
                let whole = aside.with_extension("new");
                write_new(&whole, new)?;
                if let Ok(m) = fs::metadata(self.root.join(path)) {
                    fs::set_permissions(&whole, m.permissions())?;
                }
                fs::rename(&whole, aside)?;
            }
            Ok(())
        })?;
        sync_dir(&self.aside())?;
        (self.step)("new files beside the old");
        let mut folders = BTreeSet::new();
        for (aside, path, new, is_there) in &todo {
            let at = self.root.join(path);
            let folder = at.parent().expect("inside the source").to_path_buf();
            if new.is_some() {
                self.make_folder(&folder)?;
                swap(aside, &at, *is_there)?;
            } else if let Err(e) = fs::rename(&at, aside) {
                return Err(match e.kind() {
                    ErrorKind::NotFound => Error::Moved((*path).clone()),
                    _ => e.into(),
                });
            }
            folders.insert(folder);
            (self.step)("a file swapped");
        }
        self.look_aside(Duration::MAX)?;
        side_by_side(&folders.into_iter().collect::<Vec<_>>(), |f| sync_dir(f))?;
        (self.step)("files written");
        Ok(())
    }

    fn make_folder(&self, folder: &Path) -> Result<()> {
        if folder.exists() {
            return Ok(());
        }
        let above = folder.parent().expect("inside the source");
        self.make_folder(above)?;
        match fs::create_dir(folder) {
            Err(e) if e.kind() != ErrorKind::AlreadyExists => return Err(e.into()),
            _ => {}
        }
        sync_dir(above)
    }

    /// Looks at the files that were taken away. One that is no version we know goes back. One that is, and that nobody has written to for `old`,
    /// is removed: an editor may have had it open.
    pub fn look_aside(&self, old: Duration) -> Result<()> {
        let mut names: Vec<PathBuf> = fs::read_dir(self.aside())?
            .map(|e| e.map(|e| e.path()))
            .collect::<std::io::Result<_>>()?;
        names.sort();
        let is = |n: &Path, what| n.extension().is_some_and(|e| e == what);
        for half in names.iter().filter(|n| is(n, "new")) {
            fs::remove_file(half)?;
        }
        let mut moved = None;
        for note in names.iter().filter(|n| is(n, "known")) {
            let aside = note.with_extension("");
            let Some(bytes) = read(&aside)? else {
                fs::remove_file(note)?;
                continue;
            };
            let Ok((path, marks)) =
                serde_json::from_slice::<(String, Vec<String>)>(&fs::read(note)?)
            else {
                // Cut short by a crash, before anything was swapped.
                fs::remove_file(&aside)?;
                continue;
            };
            let known = |b: Option<&[u8]>| marks.contains(&mark(b));
            if known(Some(&bytes)) {
                let age = fs::metadata(&aside)?.modified()?.elapsed();
                if age.unwrap_or_default() >= old {
                    fs::remove_file(&aside)?;
                }
                continue;
            }
            // A copy first: whoever read the file before it's back may save over it.
            let kept = self.own.join("kept");
            fs::create_dir_all(&kept)?;
            let when = aside.file_name().unwrap_or_default().to_string_lossy();
            let copy = kept.join(format!("{when}-{}", path.replace('/', "%2F")));
            write_new(&copy, &bytes)?;
            sync_dir(&kept)?;
            let at = self.root.join(&path);
            let there = read(&at)?;
            if known(there.as_deref()) {
                swap(&aside, &at, there.is_some())?;
                (self.step)("a person's edit put back");
            } else {
                // Saved again since. The newer edit is in the file.
                fs::remove_file(&aside)?;
            }
            moved = Some(path);
        }
        moved.map_or(Ok(()), |path| Err(Error::Moved(path)))
    }

    /// Edits that somebody saved in the moment in which the file was swapped. They went back, but may have been saved over since.
    pub fn kept(&self) -> Result<Vec<PathBuf>> {
        match fs::read_dir(self.own.join("kept")) {
            Ok(all) => Ok(all
                .map(|e| e.map(|e| e.path()))
                .collect::<std::io::Result<_>>()?),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(e.into()),
        }
    }
}
