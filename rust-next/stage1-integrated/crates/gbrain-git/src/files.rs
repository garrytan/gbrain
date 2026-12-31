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
    /// The checkout.
    pub top: PathBuf,
    /// The source's folder in it, with a slash at its end unless it's empty.
    pub prefix: String,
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
/// `None`: somebody who tidied up, such as `git gc`, was quicker.
fn if_there<T>(r: std::io::Result<T>) -> Result<Option<T>> {
    match r {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        r => Ok(Some(r?)),
    }
}
/// Has the loose objects that somebody has written since then on the disk. `clean`: takes empty ones away, whose content a power cut has lost.
pub fn sync_objects(objects: &Path, since: SystemTime, clean: bool) -> Result<()> {
    let (mut files, mut dirs) = (Vec::new(), Vec::new());
    for dir in fs::read_dir(objects)? {
        let dir = dir?;
        if dir.file_name().len() != 2 {
            continue;
        }
        let had = files.len();
        for f in if_there(fs::read_dir(dir.path()))?.into_iter().flatten() {
            // On macOS, reading on in a folder that's gone by now is an error.
            let Some(f) = if_there(f)? else { break };
            let Ok(m) = f.metadata() else {
                continue;
            };
            let is_object = !f.file_name().to_string_lossy().starts_with("tmp_");
            if clean && m.len() == 0 && is_object {
                if_there(fs::remove_file(f.path()))?;
            } else if m.modified()? >= since {
                files.push(f.path());
            }
        }
        if files.len() > had {
            dirs.push(dir.path());
        }
    }
    files.extend(dirs);
    side_by_side(&files, |f| {
        if let Some(f) = if_there(File::open(f))? {
            if_there(f.sync_all())?;
        }
        Ok(())
    })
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

fn nanos() -> u128 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos())
}

impl Files {
    fn aside(&self) -> PathBuf {
        self.own.join("aside")
    }
    pub fn at(&self, path: &str) -> PathBuf {
        self.top.join(&self.prefix).join(path)
    }

    /// Why nothing can be put at this path, if so. A link in the way could lead out of the source's folder.
    pub fn blocked(&self, path: &str) -> Result<Option<String>> {
        let mut at = self.top.join(&self.prefix);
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
        let nanos = nanos();
        let mut todo = Vec::new();
        for (n, (path, new)) in all.iter().enumerate() {
            let seen = read(&self.at(path))?;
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
            let note =
                serde_json::to_vec(&(format!("{}{path}", self.prefix), marks)).unwrap_or_default();
            write_new(&aside.with_extension("known"), &note)?;
            if let Some(new) = new {
                let whole = aside.with_extension("new");
                write_new(&whole, new)?;
                if let Ok(m) = fs::metadata(self.at(path)) {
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
            let at = self.at(path);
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

    /// Looks at the files that were taken away. One that is no version we know goes back. One that is, and that was taken away and last written to
    /// longer than `old` ago, is removed: an editor may have had it open.
    pub fn look_aside(&self, old: Duration) -> Result<()> {
        let mut names: Vec<PathBuf> = fs::read_dir(self.aside())?
            .map(|e| e.map(|e| e.path()))
            .collect::<std::io::Result<_>>()?;
        names.sort();
        let is = |n: &Path, what| n.extension().is_some_and(|e| e == what);
        for half in names.iter().filter(|n| is(n, "new")) {
            fs::remove_file(half)?;
        }
        let mut notes = Vec::new();
        // One pass after the other can have replaced a file while somebody writes into the first of them. The last one says what is ours in its place.
        let mut last = BTreeMap::<String, Vec<String>>::new();
        for note in names.iter().filter(|n| is(n, "known")) {
            let read = serde_json::from_slice::<(String, Vec<String>)>(&fs::read(note)?).ok();
            if let Some((path, marks)) = &read {
                last.insert(path.clone(), marks.clone());
            }
            notes.push((note, read));
        }
        let mut moved = None;
        for (note, about) in notes {
            let aside = note.with_extension("");
            let Some(bytes) = read(&aside)? else {
                fs::remove_file(note)?;
                continue;
            };
            let Some((path, marks)) = about else {
                // Cut short by a crash, before anything was swapped.
                fs::remove_file(&aside)?;
                continue;
            };
            if marks.contains(&mark(Some(&bytes))) {
                let written = fs::metadata(&aside)?.modified()?.elapsed();
                let name = aside.file_name().unwrap_or_default().to_string_lossy();
                let taken = name.split('-').next().and_then(|n| n.parse().ok());
                let taken = nanos().saturating_sub(taken.unwrap_or(0));
                let taken = Duration::from_nanos(u64::try_from(taken).unwrap_or(u64::MAX));
                if taken.min(written.unwrap_or_default()) >= old {
                    fs::remove_file(&aside)?;
                }
                continue;
            }
            // A copy first: whoever read the file before it's back may save over it.
            let kept = self.own.join("kept");
            fs::create_dir_all(&kept)?;
            let when = aside.file_name().unwrap_or_default().to_string_lossy();
            let (_, name) = path.rsplit_once('/').unwrap_or(("", &path));
            // A name can't be longer than 255 bytes.
            let short: String = name.chars().rev().take(50).collect();
            let short: String = short.chars().rev().collect();
            let copy = kept.join(format!("{when}-{}-{short}", &hash(&bytes)[..8]));
            write_new(&copy, &bytes)?;
            sync_dir(&kept)?;
            let at = self.top.join(&path);
            let there = read(&at)?;
            let is = mark(there.as_deref());
            if last[&path].contains(&is) {
                // What comes out is taken away only now, and only as it is there it's ours.
                let old = aside;
                let aside = self.aside().join(format!("{}-0", nanos()));
                let note = serde_json::to_vec(&(&path, [is])).unwrap_or_default();
                write_new(&aside.with_extension("known"), &note)?;
                fs::rename(old, &aside)?;
                sync_dir(&self.aside())?;
                (self.step)("a person's edit about to go back");
                swap(&aside, &at, there.is_some())?;
                (self.step)("a person's edit put back");
                // Somebody was quicker once more, and his is the newer one.
                if read(&aside)? != there {
                    swap(&aside, &at, true)?;
                }
            } else {
                // Saved again since. The newer edit is in the file. This one is kept itself and not only its copy: he may still be writing into it.
                File::open(&aside)?.sync_all()?;
                fs::rename(&aside, &copy)?;
                sync_dir(&kept)?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn somebody_tidies_up_while_objects_are_synced() {
        let objects = std::env::temp_dir().join(format!("gbrain-tidied-{}", std::process::id()));
        let _ = fs::remove_dir_all(&objects);
        fs::create_dir_all(&objects).unwrap();
        std::thread::scope(|s| {
            let other = s.spawn(|| {
                for _ in 0..300 {
                    for n in 16..48 {
                        let dir = objects.join(format!("{n:x}"));
                        fs::create_dir(&dir).unwrap();
                        fs::write(dir.join("an-object"), "").unwrap();
                    }
                    for n in 16..48 {
                        let _ = fs::remove_file(objects.join(format!("{n:x}/an-object")));
                        fs::remove_dir(objects.join(format!("{n:x}"))).unwrap();
                    }
                }
            });
            let mut clean = false;
            while !other.is_finished() {
                sync_objects(&objects, SystemTime::UNIX_EPOCH, clean).unwrap();
                clean = !clean;
            }
        });
        let _ = fs::remove_dir_all(&objects);
    }
}
