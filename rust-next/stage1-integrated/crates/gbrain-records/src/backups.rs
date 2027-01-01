//! A folder of backups of one brain.
//!
//! | File | Holds |
//! |---|---|
//! | `<time>.backup` | one backup: what it is of, and the hash and place of each of its pieces. Its last 32 bytes are the SHA-256 of all before them |
//! | `<time>.pieces` | the pieces that no backup before it had |
//! | `git/` | the commits of the brain's repositories, for all backups together |
//! | `damaged-<time>_<n>/` | the same as it was when a part of it was found damaged, for the backups up to that one |
//! | `README.txt` | what this folder is |
//! | `lock` | held by whoever writes here |
//!
//! A backup is a whole one: it needs no other backup, only the files that it names. It's there once its list is in place, which is the last thing
//! written, so one that was cut short has left files that nobody names. The next one removes them.

use crate::disk::{Io, open_private, sync_dir};
use crate::store::{Error, Result, lock_soon, refuse};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Read};
use std::os::unix::fs::{DirBuilderExt, FileExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Goes up with every change that an older program can't read.
const FORMAT: u64 = 1;
const LIST: &str = "backup";
const PIECES: &str = "pieces";
/// So that no repository takes the folder in.
const IGNORE: &str = "*\n";
/// What a new disk has by itself.
const OF_A_DISK: [&str; 10] =
    ["lost+found", ".DS_Store", ".Spotlight-V100", ".Trashes", ".fseventsd", ".TemporaryItems", ".DocumentRevisions-V100", ".VolumeIcon.icns", "System Volume Information", "$RECYCLE.BIN"];
const README: &str = "README.txt";
const ABOUT: &str = "Backups of a GBrain brain.\n\nThey hold its private pages too. Whoever can read this folder can read everything in the brain.\nTo get the brain back, also on another machine: gbrain engine restore <new folder> --from <this folder>\nEach backup is whole, and needs only files in this folder. Copy or move the folder as one piece.\n";
/// One place in a list: hash, file, offset and length.
const PLACE: usize = 48;
/// How often it's looked at how much room is left.
const LOOK_EVERY: u64 = 64 << 20;
const WRITE_AT_ONCE: usize = 4 << 20;
/// Each run looks at one of so many parts of what it had before, so a damaged piece is found within a month and written once more.
const LOOKED_AT: u64 = 30;

type Hash = [u8; 32];

/// How much of the disk a backup leaves free.
#[derive(Clone, Copy, Debug)]
pub enum Room {
    /// A twentieth of it, but at least half a gigabyte and at most twenty.
    Usual,
    Bytes(u64),
}
impl Room {
    /// Whether so much more fits on the disk of this folder.
    pub fn has(self, dir: &Path, more: u64) -> Result<bool> {
        let disk = rustix::fs::statvfs(dir).map_err(std::io::Error::from)?;
        let keep = match self {
            Self::Usual => (disk.f_blocks * disk.f_frsize / 20).clamp(512 << 20, 20 << 30),
            Self::Bytes(n) => n,
        };
        Ok(disk.f_bavail * disk.f_frsize >= keep.saturating_add(more))
    }
}
const NO_ROOM: &str = "no_room_for_a_backup";
pub fn is_no_room(e: &Error) -> bool {
    match e {
        Error::Refused(why) => why.starts_with(NO_ROOM),
        Error::Io(e) => matches!(e.kind(), ErrorKind::StorageFull | ErrorKind::QuotaExceeded),
        Error::Storage(why) => why.contains("No space left on device") || why.contains("Disk quota exceeded"),
    }
}

/// Some of what a backup holds: a table, or a file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Part {
    pub name: String,
    pub pieces: u64,
    pub bytes: u64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Head {
    format: u64,
    brain: String,
    /// See `RESTORED_AS`: the brains made from backups of one have its number, and go on by themselves.
    line: String,
    /// Seconds since 1970.
    at: u64,
    /// What the host says of it.
    about: Value,
    parts: Vec<Part>,
    /// The files its pieces are in, by the time in their names.
    files: Vec<String>,
}
#[derive(Clone, Copy)]
struct Place {
    hash: Hash,
    file: u32,
    offset: u64,
    len: u32,
}

/// One backup.
pub struct Kept {
    pub name: String,
    head: Head,
    places: Vec<Place>,
}
impl Kept {
    pub fn at(&self) -> u64 {
        self.head.at
    }
    pub fn brain(&self) -> &str {
        &self.head.brain
    }
    pub fn line(&self) -> &str {
        &self.head.line
    }
    pub fn about(&self) -> &Value {
        &self.head.about
    }
    pub fn parts(&self) -> &[Part] {
        &self.head.parts
    }
    pub fn bytes(&self) -> u64 {
        self.head.parts.iter().map(|p| p.bytes).sum()
    }

    /// `None` if it's damaged.
    fn read(dir: &Path, name: &str) -> Result<Option<Self>> {
        let all = std::fs::read(dir.join(format!("{name}.{LIST}")))?;
        let Some((all, sum)) = all.split_last_chunk::<32>() else {
            return Ok(None);
        };
        if Hash::from(Sha256::digest(all)) != *sum {
            return Ok(None);
        }
        let end = all.iter().position(|b| *b == b'\n').unwrap_or(all.len());
        #[derive(Deserialize)]
        struct Made {
            format: u64,
        }
        let made: Made = serde_json::from_slice(&all[..end])?;
        if made.format > FORMAT {
            return refuse(format!(
                "backup_newer: a newer version of GBrain wrote {}. Nothing was changed. Use that version or a later one",
                dir.join(format!("{name}.{LIST}")).display()
            ));
        }
        let head: Head = serde_json::from_slice(&all[..end])?;
        let place = |b: &[u8; PLACE]| Place {
            hash: b[..32].try_into().expect("32 bytes"),
            file: u32::from_le_bytes(b[32..36].try_into().expect("4 bytes")),
            offset: u64::from_le_bytes(b[36..44].try_into().expect("8 bytes")),
            len: u32::from_le_bytes(b[44..].try_into().expect("4 bytes")),
        };
        let places: Vec<_> = all[end + 1..].as_chunks::<PLACE>().0.iter().map(place).collect();
        Ok(Some(Self { name: name.into(), head, places }))
    }
}

/// Seconds since 1970 as the name of a file, in the order of time.
fn name_of(at: u64) -> String {
    crate::date_and_time(at).replace(':', "-")
}
/// Whether a backup can have this name.
pub fn is_name(name: &str) -> bool {
    let of_an_hour = name_of(0);
    name.len() == of_an_hour.len() && name.bytes().zip(of_an_hour.bytes()).all(|(a, b)| if b.is_ascii_digit() { a.is_ascii_digit() } else { a == b })
}
/// The names of the files here that end so, without the end.
fn names(dir: &Path, end: &str) -> Result<BTreeSet<String>> {
    let mut all = BTreeSet::new();
    for f in std::fs::read_dir(dir)? {
        let name = f?.file_name().to_string_lossy().into_owned();
        all.extend(name.strip_suffix(end).and_then(|n| n.strip_suffix('.')).map(str::to_owned));
    }
    Ok(all)
}

/// To read them. Nobody has to have written here since: a disk that can only be read is enough.
pub struct Backups {
    dir: PathBuf,
    /// The oldest first.
    pub all: Vec<Kept>,
    /// Lists that can't be read.
    pub damaged: Vec<String>,
}
impl Backups {
    pub fn read(dir: &Path) -> Result<Self> {
        let (mut all, mut damaged) = (Vec::new(), Vec::new());
        for name in names(dir, LIST)? {
            match Kept::read(dir, &name)? {
                Some(k) => all.push(k),
                None => damaged.push(name),
            }
        }
        Ok(Self { dir: dir.into(), all, damaged })
    }
    /// Reads pieces of `of`. One that is damaged can be whole in the file of another backup.
    pub fn open<'a>(&'a self, of: &'a Kept) -> Pieces<'a> {
        Pieces { from: self, of, files: HashMap::new() }
    }
}
pub struct Pieces<'a> {
    from: &'a Backups,
    of: &'a Kept,
    files: HashMap<String, Option<Arc<File>>>,
}
impl Pieces<'_> {
    /// Gives the pieces of one part in their order.
    pub fn each(&mut self, part: &str, mut see: impl FnMut(&[u8]) -> Result<()>) -> Result<()> {
        let mut first = 0;
        for p in &self.of.head.parts {
            let count = usize::try_from(p.pieces).expect("a 64-bit machine");
            if p.name == part {
                for i in first..first + count {
                    see(&self.piece(i)?)?;
                }
                return Ok(());
            }
            first += count;
        }
        Ok(())
    }
    fn piece(&mut self, i: usize) -> Result<Vec<u8>> {
        let damaged = || {
            let why = format!("backup_damaged: a part of the backup {} can't be read. Take another one with `--at`", self.of.name);
            Error::Refused(why)
        };
        let place = *self.of.places.get(i).ok_or_else(damaged)?;
        if let Some(bytes) = self.read(self.of, place)? {
            return Ok(bytes);
        }
        for other in self.from.all.iter().filter(|k| k.name != self.of.name) {
            for p in other.places.iter().filter(|p| p.hash == place.hash) {
                if let Some(bytes) = self.read(other, *p)? {
                    return Ok(bytes);
                }
            }
        }
        Err(damaged())
    }
    fn read(&mut self, of: &Kept, p: Place) -> Result<Option<Vec<u8>>> {
        let Some(name) = of.head.files.get(p.file as usize) else {
            return Ok(None);
        };
        if !self.files.contains_key(name) {
            let f = match File::open(self.from.dir.join(format!("{name}.{PIECES}"))) {
                Err(e) if e.kind() == ErrorKind::NotFound => None,
                f => Some(Arc::new(f?)),
            };
            self.files.insert(name.clone(), f);
        }
        let Some(file) = &self.files[name] else {
            return Ok(None);
        };
        Ok(piece_at(file, &p))
    }
}
/// `None` if it isn't what the list says.
fn piece_at(file: &File, p: &Place) -> Option<Vec<u8>> {
    let mut bytes = vec![0; p.len as usize];
    file.read_exact_at(&mut bytes, p.offset).ok()?;
    (Hash::from(Sha256::digest(&bytes)) == p.hash).then_some(bytes)
}

/// Whose backups are written.
#[derive(Clone, Debug)]
pub struct Of {
    pub brain: u128,
    pub line: String,
}
/// To write some.
pub struct Folder {
    dir: PathBuf,
    of: Of,
    room: Room,
    io: Arc<Io>,
    backups: Backups,
    _only: File,
}
impl Folder {
    /// Makes it if it isn't there. One with other files in it isn't touched, and neither is one with backups of another brain.
    pub fn open(dir: &Path, of: &Of, room: Room, io: Arc<Io>) -> Result<Self> {
        if !dir.exists() {
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
        }
        let ours = File::open(dir.join(README)).is_ok_and(|f| {
            let (first, mut start) = (ABOUT.lines().next().unwrap_or_default(), String::new());
            f.take(first.len() as u64).read_to_string(&mut start).is_ok() && start == first
        });
        if !ours {
            // A folder that was begun has the start of these.
            let is_begun = |name: &str, text: &str| std::fs::read_to_string(dir.join(name)).is_ok_and(|s| text.starts_with(&s));
            let mut is_other = false;
            for f in std::fs::read_dir(dir)? {
                let name = f?.file_name();
                let name = name.to_string_lossy();
                is_other |= !(OF_A_DISK.contains(&&*name) || name.starts_with(".Trash-") || name == ".gitignore" && is_begun(".gitignore", IGNORE) || name == README && is_begun(README, ABOUT));
            }
            if is_other {
                return refuse(format!("not_a_backup_folder: {} has other files in it. Nothing was written. Give a folder of its own", dir.display()));
            }
            // It may be in somebody's repository.
            for (name, text) in [(".gitignore", IGNORE), (README, ABOUT)] {
                let f = open_private(&dir.join(name))?;
                io.write(&f, 0, text.as_bytes())?;
                io.sync_all(&f)?;
            }
        }
        let only = lock_soon(&dir.join("lock"), "backup_running: another backup is being written into this folder")?;
        let backups = Backups::read(dir)?;
        let brain = format!("{:032x}", of.brain);
        if backups.all.iter().any(|k| k.head.brain != brain) {
            return refuse(format!("backups_of_another_brain: {} has backups of another brain. They stay as they are. Give another folder", dir.display()));
        }
        let folder = Self { dir: dir.into(), of: of.clone(), room, io, backups, _only: only };
        folder.sweep()?;
        Ok(folder)
    }
    pub fn dir(&self) -> &Path {
        &self.dir
    }
    pub fn backups(&self) -> &Backups {
        &self.backups
    }
    /// Those of this brain on this machine. The others can have what it lacks, so they are left alone.
    pub fn ours(&self) -> impl Iterator<Item = &Kept> {
        self.backups.all.iter().filter(|k| k.head.line == self.of.line)
    }
    /// Whether so many more bytes can be written here.
    pub fn has_room(&self, more: u64) -> Result<()> {
        if self.room.has(&self.dir, more)? {
            return Ok(());
        }
        refuse(format!("{NO_ROOM}: the disk with {} is nearly full, and a backup leaves some room on it. Make room there, or give a folder on another disk", self.dir.display()))
    }

    /// Removes files that no backup needs, and what one that was cut short has left.
    fn sweep(&self) -> Result<()> {
        for name in names(&self.dir, &format!("{LIST}.new"))? {
            std::fs::remove_file(self.dir.join(format!("{name}.{LIST}.new")))?;
        }
        // One whose list is damaged may still be of use to somebody.
        let mut needed: BTreeSet<&String> = self.backups.damaged.iter().collect();
        needed.extend(self.backups.all.iter().flat_map(|k| &k.head.files));
        for name in names(&self.dir, PIECES)?.iter().filter(|n| !needed.contains(n)) {
            std::fs::remove_file(self.dir.join(format!("{name}.{PIECES}")))?;
        }
        // Some disks count the room of a removed file as free only then.
        Ok(sync_dir(&self.dir)?)
    }
    fn remove(&mut self, name: &str) -> Result<()> {
        // First its list, on the disk too, so none is there whose pieces are gone.
        std::fs::remove_file(self.dir.join(format!("{name}.{LIST}")))?;
        sync_dir(&self.dir)?;
        self.backups.all.retain(|k| k.name != name);
        self.backups.damaged.retain(|n| n != name);
        self.sweep()
    }
    /// Removes the oldest that isn't `needed`. The newest always stays. Gives its name.
    pub fn remove_oldest(&mut self, needed: &BTreeSet<String>) -> Result<Option<String>> {
        let ours: Vec<_> = self.ours().map(|k| k.name.clone()).collect();
        let older = ours.split_last().map_or(&[][..], |o| o.1);
        let Some(oldest) = older.iter().find(|n| !needed.contains(*n)).cloned() else {
            return Ok(None);
        };
        self.remove(&oldest)?;
        Ok(Some(oldest))
    }
    /// Removes all but the newest so many, and the `needed` ones before them.
    pub fn keep(&mut self, most: usize, needed: &BTreeSet<String>) -> Result<Vec<String>> {
        let ours: Vec<_> = self.ours().map(|k| k.name.clone()).collect();
        let older = ours.len().saturating_sub(most.max(1));
        let gone: Vec<_> = ours.into_iter().take(older).filter(|n| !needed.contains(n)).collect();
        for name in &gone {
            self.remove(name)?;
        }
        let oldest = self.ours().next().map(|k| k.name.clone());
        let damaged: Vec<_> = self.backups.damaged.iter().filter(|n| Some(*n) < oldest.as_ref()).cloned().collect();
        for name in damaged {
            self.remove(&name)?;
        }
        Ok(gone)
    }

    /// One is there since.
    pub fn took(&mut self, made: &Made) -> Result<()> {
        self.backups.all.extend(Kept::read(&self.dir, &made.name)?);
        Ok(())
    }

    /// Begins one. It's named by the time.
    pub fn begin(&self, now: u64) -> Result<Run<'_>> {
        let mut at = now;
        // The newest is always the last by its name, also after somebody has set the clock back.
        if let Some(last) = self.backups.all.iter().map(|k| k.head.at).max() {
            at = at.max(last + 1);
        }
        while self.dir.join(format!("{}.{LIST}", name_of(at))).exists() {
            at += 1;
        }
        let name = name_of(at);
        let path = self.dir.join(format!("{name}.{PIECES}"));
        let file = OpenOptions::new().read(true).write(true).create_new(true).mode(0o600).open(&path)?;
        let (mut files, mut known) = (Vec::new(), HashMap::new());
        let mut newest = None;
        for k in self.backups.all.iter().rev() {
            let numbers: Vec<u32> = k.head.files.iter().map(|f| number_of(&mut files, f)).collect();
            for p in &k.places {
                let file = numbers.get(p.file as usize).copied().unwrap_or(u32::MAX);
                known.entry(p.hash).or_insert(Place { file, ..*p });
            }
            newest.get_or_insert(k);
        }
        let mut opened = Vec::new();
        for f in &files {
            opened.push(File::open(self.dir.join(format!("{f}.{PIECES}"))).ok());
        }
        // Of a file whose pieces are mostly not needed any more, the rest is written again, so the file goes with the last backup that needs it.
        let mut used = vec![0_u64; files.len()];
        for p in newest.iter().flat_map(|k| &k.places).map(|p| p.hash).collect::<BTreeSet<_>>() {
            let p = &known[&p];
            if let Some(n) = used.get_mut(p.file as usize) {
                *n += u64::from(p.len);
            }
        }
        for (f, used) in opened.iter_mut().zip(used) {
            if f.as_ref().is_some_and(|f| f.metadata().is_ok_and(|m| used * 2 < m.len())) {
                *f = None;
            }
        }
        known.retain(|_, p| opened.get(p.file as usize).is_some_and(Option::is_some));
        let own = u32::try_from(files.len()).expect("few files");
        files.push(name.clone());
        Ok(Run {
            folder: self,
            at,
            name,
            path,
            file,
            buffer: Vec::with_capacity(WRITE_AT_ONCE),
            written: 0,
            looked: 0,
            own,
            files,
            opened,
            known,
            parts: Vec::new(),
            is_done: false,
        })
    }
}
fn number_of(files: &mut Vec<String>, name: &str) -> u32 {
    let at = files.iter().position(|f| f == name).unwrap_or_else(|| {
        files.push(name.into());
        files.len() - 1
    });
    u32::try_from(at).expect("few files")
}

/// What was written.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Made {
    pub name: String,
    pub at: u64,
    /// All that is in it, and how much of that no backup had before.
    pub bytes: u64,
    pub new_bytes: u64,
}
/// One that is being written. Without `done` nothing of it stays.
pub struct Run<'a> {
    folder: &'a Folder,
    pub at: u64,
    pub name: String,
    path: PathBuf,
    file: File,
    buffer: Vec<u8>,
    /// How much of the file is on its way to the disk, and at how much it was last looked at the room.
    written: u64,
    looked: u64,
    own: u32,
    files: Vec<String>,
    /// `None` for one that isn't used again.
    opened: Vec<Option<File>>,
    known: HashMap<Hash, Place>,
    parts: Vec<(String, Vec<Place>)>,
    is_done: bool,
}
impl Drop for Run<'_> {
    fn drop(&mut self) {
        if !self.is_done {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}
impl Run<'_> {
    pub fn folder(&self) -> &Folder {
        self.folder
    }
    /// Its number, for `piece`.
    pub fn part(&mut self, name: &str) -> usize {
        self.parts.push((name.into(), Vec::new()));
        self.parts.len() - 1
    }
    /// The next piece of this part.
    pub fn piece(&mut self, part: usize, bytes: &[u8]) -> Result<()> {
        let hash = Hash::from(Sha256::digest(bytes));
        let looks = u64::from(hash[0]) % LOOKED_AT == self.at / 86_400 % LOOKED_AT;
        let known = self.known.get(&hash).copied().filter(|p| {
            let old = self.opened.get(p.file as usize).and_then(Option::as_ref);
            // One of this run isn't in its file yet.
            !looks || old.is_none_or(|f| piece_at(f, p).is_some())
        });
        let place = if let Some(p) = known {
            p
        } else {
            if self.buffer.len() + bytes.len() > WRITE_AT_ONCE {
                self.write()?;
            }
            let offset = self.written + self.buffer.len() as u64;
            self.buffer.extend_from_slice(bytes);
            let len = u32::try_from(bytes.len()).map_err(|_| Error::Refused("not_storable: a piece of over four gigabytes".into()))?;
            let p = Place { hash, file: self.own, offset, len };
            self.known.insert(hash, p);
            p
        };
        self.parts[part].1.push(place);
        Ok(())
    }
    fn write(&mut self) -> Result<()> {
        if self.written >= self.looked {
            self.folder.has_room(LOOK_EVERY + self.buffer.len() as u64)?;
            self.looked = self.written + LOOK_EVERY;
        }
        self.folder.io.write(&self.file, self.written, &self.buffer)?;
        self.written += self.buffer.len() as u64;
        self.buffer.clear();
        Ok(())
    }
    /// Now it's there, whatever happens to the machine.
    pub fn done(mut self, about: Value) -> Result<Made> {
        self.write()?;
        let io = &self.folder.io;
        io.sync_all(&self.file)?;
        // Only those that are used, in an order of their own.
        let (mut files, mut numbers) = (Vec::new(), BTreeMap::new());
        let mut parts = std::mem::take(&mut self.parts);
        for p in parts.iter_mut().flat_map(|p| &mut p.1) {
            p.file = *numbers.entry(p.file).or_insert_with(|| number_of(&mut files, &self.files[p.file as usize]));
        }
        let head = Head {
            format: FORMAT,
            brain: format!("{:032x}", self.folder.of.brain),
            line: self.folder.of.line.clone(),
            at: self.at,
            about,
            parts: parts.iter().map(|(name, all)| Part { name: name.clone(), pieces: all.len() as u64, bytes: all.iter().map(|p| u64::from(p.len)).sum() }).collect(),
            files,
        };
        let mut all = serde_json::to_vec(&head)?;
        all.push(b'\n');
        for p in parts.iter().flat_map(|p| &p.1) {
            all.extend_from_slice(&p.hash);
            all.extend_from_slice(&p.file.to_le_bytes());
            all.extend_from_slice(&p.offset.to_le_bytes());
            all.extend_from_slice(&p.len.to_le_bytes());
        }
        all.extend_from_slice(&Sha256::digest(&all));
        self.folder.has_room(all.len() as u64)?;
        let (at, new) = [LIST.to_owned(), format!("{LIST}.new")].map(|end| self.folder.dir.join(format!("{}.{end}", self.name))).into();
        let file = open_private(&new)?;
        io.write(&file, 0, &all)?;
        io.sync_all(&file)?;
        io.put_in_place(&new, &at)?;
        self.is_done = true;
        if self.written == 0 {
            std::fs::remove_file(&self.path)?;
        }
        Ok(Made { name: self.name.clone(), at: self.at, bytes: head.parts.iter().map(|p| p.bytes).sum(), new_bytes: self.written })
    }
}

/// Cuts a table into pieces. Where one ends depends on the keys alone, so a change leaves all pieces but its own as they are.
pub struct Cut {
    part: usize,
    piece: Vec<u8>,
    usual: usize,
}
impl Cut {
    /// `usual`: how long most are.
    pub fn new(part: usize, usual: usize) -> Self {
        Self { part, piece: Vec::with_capacity(usual * 2), usual }
    }
    pub fn row(&mut self, run: &mut Run, key: &[u8], value: &[u8]) -> Result<()> {
        for part in [key, value] {
            let len = u32::try_from(part.len()).map_err(|_| Error::Refused("not_storable: a row of over four gigabytes".into()))?;
            self.piece.extend_from_slice(&len.to_le_bytes());
            self.piece.extend_from_slice(part);
        }
        let size = key.len() + value.len() + 8;
        let hash = u64::from_le_bytes(Sha256::digest(key)[..8].try_into().expect("8 bytes"));
        let ends = hash < (u64::MAX / self.usual as u64).saturating_mul(size as u64);
        if ends && self.piece.len() * 4 >= self.usual || self.piece.len() >= self.usual * 16 {
            self.end(run)?;
        }
        Ok(())
    }
    pub fn end(&mut self, run: &mut Run) -> Result<()> {
        if !self.piece.is_empty() {
            run.piece(self.part, &self.piece)?;
            self.piece.clear();
        }
        Ok(())
    }
}
/// The rows of one piece.
pub fn rows(piece: &[u8], mut see: impl FnMut(&[u8], &[u8]) -> Result<()>) -> Result<()> {
    let mut rest = piece;
    let mut next = || -> Option<&[u8]> {
        let (len, after) = rest.split_first_chunk::<4>()?;
        let (part, after) = after.split_at_checked(u32::from_le_bytes(*len) as usize)?;
        rest = after;
        Some(part)
    };
    while let Some(key) = next() {
        let Some(value) = next() else {
            return Err(Error::Storage("a row of a backup is cut".into()));
        };
        see(key, value)?;
    }
    Ok(())
}
/// The name of the brain that `backups` are of, as `Of` has it.
pub fn brain_of(kept: &Kept) -> Result<u128> {
    u128::from_str_radix(&kept.head.brain, 16).map_err(|_| Error::Storage("a backup names no brain".into()))
}
