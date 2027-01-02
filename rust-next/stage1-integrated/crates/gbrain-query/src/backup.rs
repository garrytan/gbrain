//! A whole brain in a folder of backups, taken while it's in use, and the brain made again from one: its store, its embeddings, the commits of its
//! repositories, and every other file in its folder. Only what can be made from those is left out: the keyword index.

use crate::brain::{Brain, SOURCES, keep, listed};
use crate::records::Records;
use crate::since::{COLLECTORS, GOOGLE};
use gbrain_git::mirror::{Branch, Mirror, checkout_of, has, has_lost_its_tip, how_to_fill, size_of};
use gbrain_records::LOGS;
use gbrain_records::access::Caller;
use gbrain_records::backup::{Forgotten, Gone, Living, put_back};
use gbrain_records::backups::{Backups, Folder, Kept, Made, Of, Room, Run, is_name, is_no_room};
use gbrain_records::beside::{NAME as NOT_IN_GIT, RESTORED_AS};
use gbrain_records::disk::{Io, open_private, sync_dir};
use gbrain_records::load::row_num;
use gbrain_records::rows::{Fact, Page};
use gbrain_records::store::{Error, Result};
use gbrain_save::commands::Key;
use gbrain_save::facts::facts;
use gbrain_save::memory::fact_id;
use gbrain_sources::Place;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fs::File;
use std::io::{BufWriter, ErrorKind, Read, Write};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// How many there are, unless the disk has no room for so many.
pub const KEEP: usize = 7;
const GIT: &str = "git";
/// Begins the name of what `GIT` was when a part of it was found damaged. Then comes the name of the newest backup that may need it, and a number.
const DAMAGED: &str = "damaged-";
const SEARCH: &str = "search";
/// Repositories that are made again are in this folder of the brain, as those of a copy are.
const FILES: &str = "files";
const PIECE: usize = 64 << 10;
/// In a folder in which a brain is being made again. Held by whoever does it.
const RESTORING: &str = "restoring";

/// Whatever a brain's folder has beside these is taken as it is. The store, its log and `not-in-git` go in as one moment, the index by itself, and the
/// repositories as commits. The rest is a running engine's.
const NOT_AS_A_FILE: [&str; 13] =
    ["records.redb", LOGS[0], LOGS[1], NOT_IN_GIT, RESTORED_AS, SEARCH, FILES, "lock", RESTORING, "engine.sock", "engine.log", ".engine", ".room"];

/// What the brain says of a backup. Only what a restore can't find out itself.
#[derive(Debug, Serialize, Deserialize)]
struct About {
    /// The program that wrote it.
    engine: String,
    /// The brain's folder.
    was_at: PathBuf,
    repositories: Vec<Repository>,
    sources: Vec<Taken>,
    #[serde(default)]
    without: Vec<Without>,
}
#[derive(Debug, Serialize, Deserialize)]
struct Repository {
    branch: Branch,
    /// Commits that the store follows, if somebody has taken them out of the branch.
    also: Vec<String>,
}
#[derive(Debug, Serialize, Deserialize)]
struct Taken {
    source: String,
    /// Which repository, and its folder in there.
    repository: usize,
    inside: String,
}
/// A source whose commits aren't in the backup. All that the store has of it is.
#[derive(Debug, Serialize, Deserialize)]
struct Without {
    source: String,
    why: String,
    /// The newest backup that has them. It stays as long as no later one does.
    last_in: Option<String>,
    /// As in `Taken`, if its repository was there: a restore uses it if it still is.
    at: Option<(usize, String)>,
    /// It's archived, its folder is gone and `last_in` has all that was ever read of it, so nobody waits for a later one.
    #[serde(default)]
    is_over: bool,
}

fn refuse<T>(why: String) -> Result<T> {
    Err(Error::Refused(why))
}

impl Brain {
    /// Writes a backup into `to` and removes the oldest beyond `keep`. If the disk hasn't the room, the oldest goes first, and the newest whole one never.
    pub fn back_up_into(&self, dir: &Path, to: &Path, keep: usize, room: Room, engine: &str) -> Result<Value> {
        let (dir, to) = (dir.canonicalize()?, real(&std::path::absolute(to)?));
        if to.starts_with(&dir) {
            return refuse(format!("folder_in_the_brain: {} is in the brain's own folder, and would be lost with it. Give another one", to.display()));
        }
        let store = self.records.store();
        let mut folder = Folder::open(&to, &Of { brain: store.id(), line: line_of(&dir)? }, room, Arc::new(Io::default()))?;
        let mirror = Mirror::new(&to.join(GIT));
        let mut removed = Vec::new();
        let sources: Vec<_> = self.places().into_iter().map(|p| p.source).collect();
        let damaged = mirror.renew(folder.backups().all.last().map(|k| aside(&to, &k.name)).as_ref())?;
        sync_dir(&to)?;
        let (made, without) = loop {
            self.tidy(&folder, &mirror)?;
            match self.write_backup(&dir, &folder, &mirror, engine) {
                Err(e) if is_no_room(&e) => match folder.remove_oldest(&needed(&folder, &sources)?)? {
                    Some(name) => removed.push(name),
                    None => {
                        self.tidy(&folder, &mirror)?;
                        // A full disk says it in its own words.
                        return Err(folder.has_room(u64::MAX / 4).err().unwrap_or(e));
                    }
                },
                done => break done?,
            }
        };
        // It's there. What can't be removed is tried again with the next one.
        folder.took(&made)?;
        let needed = needed(&folder, &sources)?;
        removed.extend(folder.keep(keep, &needed)?);
        self.tidy(&folder, &mirror)?;
        let mut said = json!({ "backed_up": to, "backup": made, "removed": removed, "kept": folder.backups().all.len() });
        if !without.is_empty() {
            said["repositories_not_in_it"] = json!(without);
        }
        if let Some(why) = damaged {
            said["commits_were_damaged"] = why.into();
        }
        Ok(said)
    }
    fn tidy(&self, folder: &Folder, mirror: &Mirror) -> Result<()> {
        let names: BTreeSet<_> = folder.backups().all.iter().map(|k| k.name.clone()).collect();
        for d in damaged(folder.dir())? {
            if names.first().is_none_or(|oldest| *oldest > d.until) {
                std::fs::remove_dir_all(d.at)?;
            }
        }
        Ok(mirror.keep(&names, |more| folder.has_room(more).is_ok())?)
    }

    fn write_backup(&self, dir: &Path, folder: &Folder, mirror: &Mirror, engine: &str) -> Result<(Made, Vec<Without>)> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
        let mut run = folder.begin(now)?;
        // Before the store: a page that is saved meanwhile then lacks its embedding, and one that the store doesn't know of would keep it from getting one.
        self.index_changed()?;
        self.indexes.flush()?;
        for name in self.columns().keys() {
            let parts = ["head", "slots", "vectors"].map(|f| (f, run.part(&format!("{SEARCH}/vectors-{name}/{f}"))));
            let part = |file| parts.iter().find(|p| p.0 == file).expect("one of the three").1;
            self.indexes.column(name)?.copy(|file, piece| run.piece(part(file), piece))?;
        }
        // Before the store too: how far a service was read. What was read since is then read again after a restore, and nothing is missing.
        self.files(dir, Path::new(""), true, &mut run)?;
        let moment = self.records.engine().moment(dir)?;
        moment.write(&mut run)?;
        self.files(dir, Path::new(""), false, &mut run)?;
        // Last, so the repositories have at least what the store has.
        let mut about = About { engine: engine.into(), was_at: dir.into(), repositories: Vec::new(), sources: Vec::new(), without: Vec::new() };
        for place in self.places() {
            let followed = moment.now().unchecked().followed(&place.source)?;
            if let Err(e) = commits(&place, followed, folder, mirror, &run.name, &mut about) {
                if is_no_room(&e) {
                    return Err(e);
                }
                // The rest is worth having all the same, and the pages are in the store.
                // A folder that nobody may look into is there.
                let is_over = place.root.try_exists().is_ok_and(|is| !is) && self.records.store().newest().access.is_archived(&place.source);
                about.without.push(Without { source: place.source, why: e.to_string(), last_in: None, at: None, is_over });
            }
        }
        for w in &mut about.without {
            w.last_in = last_in(folder, &w.source)?;
            if w.is_over {
                let last = moment.now().unchecked().followed(&w.source)?;
                w.is_over = match (&w.last_in, last) {
                    (Some(at), Some(commit)) => has_up_to(folder, at, &w.source, &commit)? && mirror.has_commit(&commit),
                    _ => false,
                };
            }
        }
        drop(moment);
        Ok((run.done(serde_json::to_value(&about)?)?, about.without))
    }
    /// All repositories that it follows, also those that aren't there.
    fn places(&self) -> Vec<Place> {
        let Records::Followed(brain) = &self.records else {
            return Vec::new();
        };
        let mut all: Vec<_> = brain.sources().iter().filter_map(|s| brain.place(s).ok()).collect();
        all.extend(brain.gone().into_values().map(|g| g.0));
        all
    }
    /// Those that say how far a service was read, or the others.
    fn files(&self, dir: &Path, inside: &Path, positions: bool, run: &mut Run) -> Result<()> {
        let mut all = std::fs::read_dir(dir.join(inside))?.collect::<std::io::Result<Vec<_>>>()?;
        all.sort_by_key(std::fs::DirEntry::file_name);
        for f in all {
            let (name, at) = (f.file_name(), inside.join(f.file_name()));
            // One that is just being written has a name of its own until it's whole.
            let is_ours = inside.as_os_str().is_empty() && NOT_AS_A_FILE.iter().any(|n| *n == name);
            if is_ours || [".new", ".tmp", ".lock"].iter().any(|end| name.to_string_lossy().ends_with(end)) {
                continue;
            }
            let kind = f.file_type()?;
            if kind.is_dir() {
                self.files(dir, &at, positions, run)?;
            } else if kind.is_file() && positions == (inside == Path::new(GOOGLE) || inside == Path::new(COLLECTORS) && at.extension().is_some_and(|e| e == "state")) {
                let Some(named) = at.to_str() else {
                    return refuse(format!("odd_name: {} has a name that is no text, so it can't be in a backup. Give it another", dir.join(&at).display()));
                };
                let mut file = match File::open(dir.join(&at)) {
                    // It was there a moment ago.
                    Err(e) if e.kind() == ErrorKind::NotFound => continue,
                    file => file?,
                };
                let part = run.part(named);
                let mut piece = Vec::with_capacity(PIECE);
                while Read::by_ref(&mut file).take(PIECE as u64).read_to_end(&mut piece)? > 0 {
                    run.piece(part, &piece)?;
                    piece.clear();
                }
            }
        }
        Ok(())
    }
}
/// The folder without links, whether it's there or not.
fn real(at: &Path) -> PathBuf {
    at.canonicalize().unwrap_or_else(|_| match (at.parent(), at.file_name()) {
        (Some(above), Some(name)) => real(above).join(name),
        _ => at.into(),
    })
}

fn commits(place: &Place, followed: Option<String>, folder: &Folder, mirror: &Mirror, name: &str, about: &mut About) -> Result<()> {
    let (top, inside) = checkout_of(&place.root)?;
    let known = about.repositories.iter().position(|r| r.branch.at == top && r.branch.name == place.branch);
    let repository = if let Some(n) = known {
        n
    } else {
        let branch = Branch::of(&place.root, &place.branch)?;
        about.repositories.push(Repository { branch, also: Vec::new() });
        about.repositories.len() - 1
    };
    let r = &mut about.repositories[repository];
    if r.branch.commit.is_none() && (followed.is_some() || has_lost_its_tip(&place.root, &place.branch)?) {
        return refuse(format!("the newest commit of the branch {} in {} can't be read", place.branch, top.display()));
    }
    // Of another repository that was put here nothing is known. `restore` says so then, as a start does.
    let also = followed.filter(|c| r.branch.commit.as_ref() != Some(c) && !r.also.contains(c) && has(&place.root, c));
    let is_new = also.is_some();
    r.also.extend(also);
    if !mirror.has(&r.branch, &r.also) {
        folder.has_room(size_of(&place.root)?.saturating_sub(mirror.size()?))?;
    }
    let source = place.source.clone();
    match mirror.take(&r.branch, &r.also, &format!("{name}/{repository}")).map_err(Error::from) {
        Err(e) if is_no_room(&e) => return Err(e),
        Err(e) => {
            let why = how_to_fill(&place.root).map_or_else(|| e.to_string(), |how| format!("{} was cloned with a filter and lacks older files. This gets them: {how}", top.display()));
            // Whoever shares the repository may have all that he needs of it.
            if is_new { r.also.pop(); }
            about.without.push(Without { source, why, last_in: None, at: Some((repository, inside)), is_over: false });
        }
        Ok(()) => about.sources.push(Taken { source, repository, inside }),
    }
    Ok(())
}
fn about_of(k: &Kept) -> Result<About> {
    Ok(serde_json::from_value(k.about().clone())?)
}
/// The newest backup that has the commits of this source.
fn last_in(folder: &Folder, source: &str) -> Result<Option<String>> {
    let mut last = None;
    for k in folder.ours() {
        if about_of(k)?.sources.iter().any(|s| s.source == source) {
            last = Some(k.name.clone());
        }
    }
    Ok(last)
}
/// Whether the backup of this name has the source as it was at this commit.
fn has_up_to(folder: &Folder, backup: &str, source: &str, commit: &str) -> Result<bool> {
    let Some(k) = folder.ours().find(|k| k.name == backup) else { return Ok(false) };
    let about = about_of(k)?;
    let of = about.sources.iter().find(|s| s.source == source).map(|s| &about.repositories[s.repository]);
    Ok(of.is_some_and(|r| r.branch.commit.iter().chain(&r.also).any(|c| c == commit)))
}
/// For each of these sources the last backup that has its commits. One that is just being made may lack them.
fn needed(folder: &Folder, sources: &[String]) -> Result<BTreeSet<String>> {
    sources.iter().filter_map(|s| last_in(folder, s).transpose()).collect()
}
/// Where the commits go if a part of them is damaged. What is there already can have some that these lack, and the other way round.
fn aside(to: &Path, name: &str) -> Mirror {
    let all = damaged(to).unwrap_or_default();
    let number = all.iter().filter(|d| d.until == name).map(|d| d.number + 1).max().unwrap_or(1);
    Mirror::new(&to.join(format!("{DAMAGED}{name}_{number}")))
}
struct Damaged {
    at: PathBuf,
    /// The name of the newest backup that may need it.
    until: String,
    number: u32,
}
/// The newest first. A folder that only begins like one of them is somebody else's.
fn damaged(to: &Path) -> Result<Vec<Damaged>> {
    let mut all = Vec::new();
    for f in std::fs::read_dir(to)? {
        let at = f?.path();
        let Some((until, number)) = at.file_stem().and_then(|n| n.to_str()?.strip_prefix(DAMAGED)?.rsplit_once('_')) else { continue };
        if let (Ok(number), true, None | Some("sha256")) = (number.parse(), is_name(until), at.extension().map(|e| e.to_str().unwrap_or_default())) {
            all.push(Damaged { until: until.into(), number, at });
        }
    }
    all.sort_by(|a, b| (&b.until, b.number).cmp(&(&a.until, a.number)));
    Ok(all)
}

/// What there is in a folder of backups, the newest first.
pub fn list(from: &Path) -> Result<Value> {
    let all = Backups::read(from)?;
    // Older versions didn't note it.
    let without = |k: &Kept| k.about()["without"].as_array().map(|all| all.iter().map(|w| w["source"].clone()).collect::<Vec<_>>());
    let of = |k: &Kept| json!({ "name": k.name, "at": k.at(), "brain": k.brain(), "bytes": k.bytes(), "was_at": k.about()["was_at"], "without_the_commits_of": without(k) });
    Ok(json!({ "backups": all.all.iter().rev().map(of).collect::<Vec<_>>(), "damaged": all.damaged }))
}

/// Which one is meant: the newest, or that of this name.
fn chosen<'a>(all: &'a Backups, from: &Path, name: Option<&str>) -> Result<&'a Kept> {
    let found = match name {
        Some(name) => all.all.iter().find(|k| k.name == name),
        None => all.all.last(),
    };
    let Some(found) = found else {
        let there: Vec<_> = all.all.iter().map(|k| k.name.as_str()).collect();
        return refuse(format!("no_backup: {} has no such backup that can be read. It has: {}", from.display(), if there.is_empty() { "none".into() } else { there.join(", ") }));
    };
    // Two brains with the same number, of which each has something that the other lacks.
    if name.is_none() && all.all.iter().any(|k| k.line() != found.line()) {
        return refuse(format!("which_backup: {} has backups of this brain from more than one machine. Say which with `--at`: {}", from.display(), all.all.iter().map(|k| format!("{} of {}", k.name, k.about()["was_at"])).collect::<Vec<_>>().join(", ")));
    }
    Ok(found)
}

/// Removes a folder that was begun. Without its mark it's something else: the brain that was there, if it couldn't get its other name.
struct Begun(PathBuf);
impl Drop for Begun {
    fn drop(&mut self) {
        let _ = if self.0.join(RESTORING).exists() { clear(&self.0) } else { std::fs::remove_dir(&self.0) };
    }
}
/// The mark goes last. If this is cut short, the next one still knows what the rest is. A Git or `cp` of a restore that was killed can go on for a moment
/// and write there, until its folder is gone.
fn clear(at: &Path) -> std::io::Result<()> {
    let until = Instant::now() + Duration::from_secs(30);
    loop {
        match clear_once(at) {
            Err(e) if e.kind() == ErrorKind::DirectoryNotEmpty && Instant::now() < until => std::thread::sleep(Duration::from_millis(5)),
            done => return done,
        }
    }
}
fn clear_once(at: &Path) -> std::io::Result<()> {
    for f in std::fs::read_dir(at)? {
        let f = f?;
        if f.file_name() != RESTORING {
            if f.file_type()?.is_dir() { std::fs::remove_dir_all(f.path())? } else { std::fs::remove_file(f.path())? }
        }
    }
    match std::fs::remove_file(at.join(RESTORING)) {
        Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    std::fs::remove_dir(at)
}
fn begin(dir: &Path) -> Result<(Begun, File)> {
    let mut name = std::ffi::OsString::from(".");
    name.push(dir.file_name().ok_or_else(|| Error::Refused("bad_folder: the new brain needs a folder with a name".into()))?);
    name.push(".restoring");
    let at = dir.with_file_name(name);
    let mark = at.join(RESTORING);
    // An empty one is of a restore that was cut short before its mark or after it.
    if at.exists() && std::fs::remove_dir(&at).is_err() {
        let old = File::open(&mark).map_err(|_| Error::Refused(format!("folder_in_use: {} is needed for a moment, and there is something else. Move it away", at.display())))?;
        if old.try_lock().is_err() {
            return refuse("restore_running: somebody is restoring into this folder already".into());
        }
        clear(&at)?;
    }
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&at)?;
    let begun = Begun(at);
    let mark = open_private(&mark)?;
    mark.try_lock().map_err(|_| Error::Refused("restore_running: somebody is restoring into this folder already".into()))?;
    Ok((begun, mark))
}

/// Makes the brain again in a folder that isn't there, or is empty. It's there whole or not at all. A repository that is still where it was, and that no
/// brain follows any more, is used as it is, and the others are made in the brain's folder.
pub fn restore(from: &Path, name: Option<&str>, dir: &Path) -> Result<(Brain, Value)> {
    let dir = &std::path::absolute(dir)?;
    if !is_empty(dir)? {
        return refuse(format!("folder_not_empty: {} has something in it. Give a new folder", dir.display()));
    }
    put_in(from, name, dir, None)
}
/// The same in the place of a brain that is there. That one's folder stays beside it under another name. What was purged, withdrawn or made private in it
/// since the backup stays so, and the repositories stay as they are now.
pub fn replace(from: &Path, name: Option<&str>, dir: &Path) -> Result<(Brain, Value)> {
    let dir = &dir.canonicalize()?;
    if is_empty(dir)? {
        return refuse(format!("no_brain: there is no brain in {}", dir.display()));
    }
    // Nobody else has it open until the new one is in its place.
    let old = match Brain::open_still(dir) {
        Err(Error::Refused(why)) if why.starts_with("brain_in_use") || why.starts_with("no_brain") => return Err(Error::Refused(why)),
        old => old,
    };
    put_in(from, name, dir, Some(old))
}
fn is_empty(dir: &Path) -> Result<bool> {
    match std::fs::read_dir(dir) {
        Ok(mut all) => Ok(all.next().is_none()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(true),
        Err(e) => Err(e.into()),
    }
}
/// `old`: the brain that is there, or why it can't be opened.
fn put_in(from: &Path, name: Option<&str>, dir: &Path, old: Option<Result<Brain>>) -> Result<(Brain, Value)> {
    let all = Backups::read(from)?;
    let kept = chosen(&all, from, name)?;
    let about = about_of(kept)?;
    let living = match &old {
        Some(Ok(old)) => {
            if format!("{:032x}", old.records.store().id()) != kept.brain() {
                return refuse(format!("another_brain: the backup is of another brain than the one in {}. Nothing was changed. Restore it into a new folder", dir.display()));
            }
            Some(Living { line: line_of(dir)?, now: old.records.store().snapshot()? })
        }
        _ => None,
    };
    let (begun, _mark) = begin(dir)?;
    let at = &begun.0;
    if !Room::Bytes(0).has(at, kept.bytes())? {
        return refuse(format!("disk_full: the brain takes about {} GB, and the disk of {} has less", (kept.bytes() >> 30) + 1, dir.display()));
    }
    let mut pieces = all.open(kept);
    for part in kept.parts().iter().filter(|p| !gbrain_records::backup::PARTS.contains(&p.name.as_str())) {
        let to = Path::new(&part.name);
        if to.components().any(|c| !matches!(c, Component::Normal(_))) {
            return refuse(format!("backup_damaged: it has a file called {}", part.name));
        }
        let to = at.join(to);
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(to.parent().unwrap_or(at))?;
        let mut file = BufWriter::with_capacity(1 << 20, open_private(&to)?);
        pieces.each(&part.name, |piece| Ok(file.write_all(piece)?))?;
        file.into_inner().map_err(std::io::IntoInnerError::into_error)?.sync_all()?;
    }
    let follows = at.join(SOURCES).exists();
    let mut forgotten = put_back(&all, kept, at, living.as_ref(), &crate::records::options(follows))?;
    let repositories = if follows { places(&about, &kept.name, from, at, old.is_some().then_some(dir))? } else { json!([]) };

    // It neither commits nor pushes yet: nobody has looked at it.
    let brain = Brain::open_still(at)?;
    if let Some(living) = &living {
        forget_again(&brain, living, &kept.name, &mut forgotten)?;
    }
    drop(living);
    brain.flush()?;
    drop(brain);
    if let Some(old) = &old {
        // One that can't be read doesn't say which brain it was.
        crate::since::go_on(dir, old.as_ref().ok(), old.is_ok() || about.was_at == dir, at)?;
    }
    let mut said = json!({ "restored": dir, "from": kept.name, "made_at": kept.at(), "repositories": repositories });
    if let Some(old) = old {
        let beside = free_name(dir, kept.at().max(SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())));
        swap(at, dir, &beside)?;
        said["was_there"] = json!(beside);
        match old {
            Ok(_) => said["forgotten_since"] = serde_json::to_value(forgotten)?,
            Err(e) => said["not_known_what_was_forgotten_since"] = e.to_string().into(),
        }
    } else {
        std::fs::rename(at, dir)?;
    }
    sync_dir(dir.parent().unwrap_or(Path::new("/")))?;
    std::fs::remove_file(dir.join(RESTORING))?;
    let brain = Brain::open_still(dir)?;
    Ok((brain, said))
}
/// The text of the pages still says what is to be forgotten. This does it as the brain's owner would, on top of the newest commits. No save can close a fact on
/// an open page, so those that Git's newest commit doesn't close are said.
fn forget_again(brain: &Brain, living: &Living, from: &str, forgotten: &mut Forgotten) -> Result<()> {
    if let Records::Followed(files) = &brain.records {
        for source in files.sources() {
            // What is wrong with one is said by the next `sync`.
            let _ = files.read_on(&source);
        }
        brain.index_changed()?;
    }
    let ask = |name: &str, params: &Value| brain.command(Caller::local(), Key::default(), name, params);
    let fact = |id: u64| brain.records.store().snapshot()?.unchecked().get::<Fact>(id, 0);
    // Also what came with Git's commits.
    let gone = brain.records.store().snapshot()?.gone_in(&living.now)?;
    for (id, was, how) in gone {
        let about = match was.about_whom() {
            "" => was.source.clone(),
            whom => format!("{}/{whom}", was.source),
        };
        if matches!(how, Gone::Perhaps) {
            forgotten.perhaps_forgotten.push(format!("{} about {about}", fact_id(brain.records.store(), id, &was)));
            continue;
        }
        forgotten.facts += 1;
        forgotten.facts_about.insert(about);
        // One can take others along.
        let Some(f) = fact(id)?.filter(|f| f.text == was.text) else { continue };
        let id = fact_id(brain.records.store(), id, &f);
        let said = ask("forget", &json!({ "id": id, "reason": "forgotten before the brain was restored", "request_id": format!("restored {from} {id}") }))?;
        if !said["refused"].is_null() {
            forgotten.still_there.push(format!("{id}: {}", said["refused"]["message"].as_str().unwrap_or_default()));
        }
    }
    let mut open = BTreeSet::new();
    for id in &forgotten.to_close {
        let Some(f) = fact(*id)?.filter(|f| f.in_file) else { continue };
        let Some(page) = brain.records.store().snapshot()?.unchecked().get::<Page>(f.page, 0)?.filter(|p| !p.is_private()) else { continue };
        let is = ask("get_page", &json!({ "slug": page.slug, "source_id": page.source, "include_content": true }))?;
        let rows = is["answer"]["content"].as_str().and_then(|text| facts(text).ok()).unwrap_or_default();
        if rows.iter().any(|r| Some(r.row) == row_num(&f.kept) && r.visibility == "world") {
            open.insert(format!("{}/{}", page.source, page.slug));
        }
    }
    forgotten.still_open = open.into_iter().collect();
    Ok(())
}
/// Whose backups these are. See `RESTORED_AS`.
fn line_of(dir: &Path) -> Result<String> {
    match std::fs::read_to_string(dir.join(RESTORED_AS)) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(String::new()),
        line => Ok(line?),
    }
}
fn free_name(dir: &Path, at: u64) -> PathBuf {
    let name = |at| {
        let mut name = dir.file_name().unwrap_or_default().to_owned();
        name.push(format!(".before-{}", gbrain_records::date_and_time(at).replace(':', "-")));
        dir.with_file_name(name)
    };
    (at..).map(name).find(|n| !n.exists()).expect("some second is free")
}
/// One of them is always there. What is under the name of a folder that is being made and has no mark in it is never removed.
fn swap(new: &Path, dir: &Path, beside: &Path) -> Result<()> {
    use rustix::fs::{CWD, RenameFlags, renameat_with};
    if renameat_with(CWD, new, CWD, dir, RenameFlags::EXCHANGE).is_ok() {
        return Ok(std::fs::rename(new, beside).inspect_err(|_| {
            let _ = renameat_with(CWD, new, CWD, dir, RenameFlags::EXCHANGE);
        })?);
    }
    // A disk that can't do both in one step.
    std::fs::rename(dir, beside)?;
    Ok(std::fs::rename(new, dir).inspect_err(|_| drop(std::fs::rename(beside, dir)))?)
}
/// Where each source's files are from now on. `name`: of the backup. `living`: the brain whose place this one takes, with the repositories in its folder.
fn places(about: &About, name: &str, from: &Path, dir: &Path, living: Option<&Path>) -> Result<Value> {
    let mut places: Vec<Place> = listed(SOURCES, &std::fs::read(dir.join(SOURCES))?)?;
    let from = from.canonicalize()?;
    // The one that was there first has most of it. A later one was made from what the repositories had then, which can be less.
    let aside = damaged(&from)?.into_iter().rev().filter(|d| d.until.as_str() >= name).map(|d| d.at.with_extension(""));
    let mirrors: Vec<_> = aside.chain([from.join(GIT)]).map(|at| Mirror::new(&at)).collect();
    // Two brains in one repository would each commit what the other doesn't know of.
    let is_free = !about.was_at.join("records.redb").exists() || living.is_some_and(|l| l == about.was_at);
    // Repositories have the names of sources that used to be in them, so one can be in the place where another would go.
    let of = |source: &str| about.sources.iter().find(|s| s.source == source).map(|s| s.repository);
    let owns = about.repositories.iter().enumerate().filter_map(|(n, r)| Some((Some(n), String::new(), r.branch.at.strip_prefix(&about.was_at).ok()?.to_path_buf())));
    let owns: Vec<_> = owns.chain(places.iter().filter(|p| of(&p.source).is_none()).map(|p| (None, p.source.clone(), p.root.clone()))).collect();
    let free = |source: &str| {
        let is_anothers = |at: &Path| owns.iter().any(|(n, s, root)| root.starts_with(at) && if n.is_some() { *n != of(source) } else { s != source });
        let names = std::iter::once(source.to_owned()).chain((2..).map(|n| format!("{source}-{n}")));
        names.map(|n| Path::new(FILES).join(n)).find(|at| !dir.join(at).exists() && !is_anothers(at)).expect("some number is free")
    };
    let mut roots = Vec::new();
    for (n, r) in about.repositories.iter().enumerate() {
        let own = r.branch.at.strip_prefix(&about.was_at).ok();
        // One in the folder of the brain that is replaced goes on in the new folder.
        let at = own.and_then(|own| Some(living?.join(own))).unwrap_or_else(|| r.branch.at.clone());
        let is_there = is_free && (own.is_none() || living.is_some()) && Branch::of(&at, &r.branch.name).is_ok_and(|b| b.at == at && b.commit.is_some());
        let whole = || r.branch.commit.iter().chain(&r.also).all(|c| has(&at, c));
        roots.push(if is_there && whole() {
            if let Some(own) = own {
                copy(&at, &dir.join(own))?;
            }
            Ok((own.map_or(at, Path::to_path_buf), "as_it_was", None))
        } else if let Some(first) = about.sources.iter().find(|s| s.repository == n) {
            let root = free(&first.source);
            give(&mirrors, r, &dir.join(&root))?.map(|damage| (root, "from_the_backup", damage))
        } else {
            Err(None)
        });
    }
    let mut said = Vec::new();
    for p in &mut places {
        let without = about.without.iter().find(|w| w.source == p.source);
        let at = about.sources.iter().find(|s| s.source == p.source).map(|s| (s.repository, &s.inside)).or_else(|| without?.at.as_ref().map(|(n, inside)| (*n, inside)));
        let why = match at.map(|(n, inside)| (&roots[n], inside)) {
            Some((Ok((root, how, damage)), inside)) => {
                p.root = root.join(inside);
                // A folder without a file has none in Git.
                std::fs::create_dir_all(dir.join(&p.root))?;
                said.push(json!({ "source": p.source, "is": how, "path": p.root }));
                // Another source in the same repository can need less of it.
                let damage = damage.as_ref().or(without.map(|w| &w.why)).filter(|_| *how != "as_it_was");
                if let (Some(why), Some(said)) = (damage, said.last_mut()) {
                    said["without_history"] = json!(why);
                }
                continue;
            }
            Some((Err(why), _)) => why.clone(),
            None => None,
        };
        // Whoever has the folder now goes on alone. This brain looks for its own under this name.
        if !is_free {
            p.root = free(&p.source);
        }
        let is_there = Branch::of(&dir.join(&p.root), &p.branch).is_ok_and(|b| b.commit.is_some());
        said.push(json!({ "source": p.source, "is": if is_there { "as_it_was" } else { "not_in_the_backup" }, "path": p.root, "why": why.or_else(|| without.map(|w| w.why.clone())), "last_in": without.and_then(|w| w.last_in.as_ref()) }));
    }
    keep(dir, SOURCES, &serde_json::to_vec_pretty(&places)?)?;
    Ok(said.into())
}
/// Makes a repository again from the first that can, and only its newest files if a part of its history is damaged everywhere. `Err`: it can't be, and why.
fn give(mirrors: &[Mirror], r: &Repository, to: &Path) -> Result<std::result::Result<Option<String>, Option<String>>> {
    let mut why = None;
    for history in [true, false] {
        for m in mirrors {
            match m.give(&r.branch, &r.also, to, history) {
                Ok(()) => return Ok(Ok(why.filter(|_| to.join(".git/shallow").exists()))),
                Err(e @ gbrain_git::Error::Io(_)) => return Err(e.into()),
                Err(e) => {
                    let e = Error::from(e);
                    if is_no_room(&e) {
                        return Err(e);
                    }
                    std::fs::remove_dir_all(to)?;
                    why.get_or_insert(e.to_string());
                }
            }
        }
    }
    Ok(Err(why))
}
/// All of it, also what somebody has changed and not committed. It runs in the new folder, so once that one is removed it can't write into the next.
fn copy(from: &Path, to: &Path) -> Result<()> {
    let (Some(into), Some(name)) = (to.parent(), to.file_name()) else {
        return Err(Error::Storage(format!("{} can't be copied to", to.display())));
    };
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(into)?;
    let said = std::process::Command::new("cp").current_dir(into).args(["-a", "--"]).args([from.as_os_str(), name]).output()?;
    if said.status.success() { Ok(()) } else { Err(Error::Storage(format!("cp: {}", String::from_utf8_lossy(&said.stderr)))) }
}
