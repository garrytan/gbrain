//! `keys.bin` and its copies: one 32-byte key for each page and fact.
//!
//! Everything readable that belongs to an owner is stored encrypted with its key, so overwriting that key makes every copy of the rows
//! unreadable at once: live rows, old versions, pages redb has freed, backups. The file therefore must never be lost, never be silently
//! wrong, and never be kept as history. Each key has its own checksum, bound to its owner. A key is written once, in a place of its own,
//! and overwritten only to erase it, so a write that a crash cuts short damages nothing else in the file.

use crate::disk::{Io, open_private};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::File;
use std::io::{self, Read};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub type Key = [u8; 32];
const ERASED: Key = [0; 32];
const MAGIC: [u8; 8] = *b"GBKEYS1\n";

/// Owner 0 is the store: its key covers members and rules, and salts the hashes in `lookup`.
pub const STORE: u64 = 0;
/// The log's own key. A purge replaces it, which makes everything logged before the purge unreadable.
pub const LOG: u64 = u64::MAX;

const SLOT: u64 = 40;
/// Two headers come first and are written in turn, so one of them is always whole.
fn place(owner: u64) -> u64 {
    SLOT * match owner {
        STORE => 2,
        LOG => 3,
        n => n + 3,
    }
}
fn owner_at(n: u64) -> u64 {
    match n {
        2 => STORE,
        3 => LOG,
        n => n - 3,
    }
}
/// How many places are read at once.
const MANY: usize = 4096;
fn checksum(owner: u64, body: &[u8]) -> [u8; 8] {
    Sha256::new()
        .chain_update(MAGIC)
        .chain_update(owner.to_le_bytes())
        .chain_update(body)
        .finalize()[..8]
        .try_into()
        .unwrap()
}

/// What a place in the file holds.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Slot {
    Key(Key),
    Erased,
    Empty,
    Damaged,
}
fn slot(owner: u64, raw: &[u8; SLOT as usize]) -> Slot {
    let body: Key = raw[..32].try_into().unwrap();
    if raw[32..] == checksum(owner, &body) {
        if body == ERASED {
            Slot::Erased
        } else {
            Slot::Key(body)
        }
    } else if *raw == [0; SLOT as usize] {
        Slot::Empty
    } else {
        Slot::Damaged
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Header {
    /// The first half of the brain's number.
    pub brain: u64,
    /// Two brains made from one backup give out the same page numbers with different keys. Each has its own number here, and its own copies.
    pub instance: u64,
    /// How many times keys have been erased. A file with fewer than the rows know of is an old copy.
    pub purges: u64,
}

impl Header {
    /// The same brain, and not one restored from the same backup.
    pub fn is_of(&self, other: Self) -> bool {
        (self.brain, self.instance) == (other.brain, other.instance)
    }
}

pub struct KeyFile {
    pub path: PathBuf,
    pub file: File,
    io: Arc<Io>,
    random: File,
    /// Owners whose keys were written since the copies were last told.
    changed: Mutex<BTreeSet<u64>>,
}

impl KeyFile {
    /// Written whole beside its place and moved there, so a half-made file is never found.
    pub fn create_new(path: &Path, io: Arc<Io>) -> io::Result<Self> {
        let tmp = part(path);
        if tmp.exists() {
            Self::destroy(&tmp)?;
        }
        let mut k = Self {
            path: tmp.clone(),
            file: open_private(&tmp)?,
            io,
            random: File::open("/dev/urandom")?,
            changed: Mutex::default(),
        };
        k.replace(STORE)?;
        k.replace(LOG)?;
        let Slot::Key(store) = k.read(STORE)? else {
            return Err(io::Error::other("the new key can't be read back"));
        };
        k.set_header(Header {
            brain: (brain_of(&store) >> 64) as u64,
            instance: k.new_instance()?,
            purges: 0,
        })?;
        k.sync()?;
        std::fs::rename(&tmp, path)?;
        gbrain_wal::fs::sync_dir_strict(&parent(path)?)?;
        k.path = path.to_owned();
        Ok(k)
    }
    pub fn open(path: &Path, io: Arc<Io>) -> io::Result<Self> {
        Ok(Self {
            path: path.to_owned(),
            file: File::options().read(true).write(true).open(path)?,
            io,
            random: File::open("/dev/urandom")?,
            changed: Mutex::default(),
        })
    }
    pub fn random<const N: usize>(&self) -> io::Result<[u8; N]> {
        let mut out = [0; N];
        (&self.random).read_exact(&mut out)?;
        Ok(out)
    }

    pub fn new_instance(&self) -> io::Result<u64> {
        Ok(u64::from_be_bytes(self.random()?))
    }

    fn raw(&self, at: u64) -> io::Result<[u8; SLOT as usize]> {
        let (mut out, mut have) = ([0; SLOT as usize], 0);
        while have < out.len() {
            match self.file.read_at(&mut out[have..], at + have as u64)? {
                0 => break,
                n => have += n,
            }
        }
        Ok(out)
    }
    /// `None` if neither header is whole: this isn't a key file, or it is damaged.
    pub fn header(&self) -> io::Result<Option<Header>> {
        Ok(self.newest_header()?.map(|h| h.1))
    }
    fn newest_header(&self) -> io::Result<Option<(u64, Header)>> {
        let mut out: Option<(u64, Header)> = None;
        for n in 0..2 {
            let raw = self.raw(n * SLOT)?;
            if raw[..8] != MAGIC || raw[32..] != checksum(n, &raw[..32]) {
                continue;
            }
            let h = Header {
                brain: u64::from_be_bytes(raw[8..16].try_into().unwrap()),
                instance: u64::from_be_bytes(raw[16..24].try_into().unwrap()),
                purges: u64::from_be_bytes(raw[24..32].try_into().unwrap()),
            };
            if out.is_none_or(|(_, o)| h.purges > o.purges) {
                out = Some((n, h));
            }
        }
        Ok(out)
    }
    /// Written over the older of the two, so the newer one stays until this one is whole.
    pub fn set_header(&self, h: Header) -> io::Result<()> {
        let n = self.newest_header()?.map_or(0, |(n, _)| 1 - n);
        let mut raw = [0; SLOT as usize];
        raw[..8].copy_from_slice(&MAGIC);
        raw[8..16].copy_from_slice(&h.brain.to_be_bytes());
        raw[16..24].copy_from_slice(&h.instance.to_be_bytes());
        raw[24..32].copy_from_slice(&h.purges.to_be_bytes());
        let sum = checksum(n, &raw[..32]);
        raw[32..].copy_from_slice(&sum);
        self.io.write(&self.file, n * SLOT, &raw)
    }

    pub fn read(&self, owner: u64) -> io::Result<Slot> {
        Ok(slot(owner, &self.raw(place(owner))?))
    }
    fn write(&self, owner: u64, body: &Key) -> io::Result<()> {
        let mut raw = [0; SLOT as usize];
        raw[..32].copy_from_slice(body);
        raw[32..].copy_from_slice(&checksum(owner, body));
        // Told once the write is done, so nobody who asks what changed can still find the old key there.
        let mut changed = self.changed.lock().unwrap();
        self.io.write(&self.file, place(owner), &raw)?;
        changed.insert(owner);
        Ok(())
    }
    /// `None` once the owner has been erased. A damaged key is an error, never a wrong key.
    pub fn get(&self, owner: u64) -> io::Result<Option<Key>> {
        match self.read(owner)? {
            Slot::Key(k) => Ok(Some(k)),
            Slot::Erased => Ok(None),
            Slot::Empty | Slot::Damaged => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "keys_damaged: the key of {} in {} is damaged",
                    name(owner),
                    self.path.display()
                ),
            )),
        }
    }
    /// A key for an owner that has none. Replaying the log after a crash meets owners that already have theirs, and a backup may hold rows
    /// under it, so an existing key is kept. A write that the crash cut short left nothing any row uses.
    pub fn create(&self, owner: u64) -> io::Result<()> {
        if matches!(self.read(owner)?, Slot::Key(_) | Slot::Erased) {
            return Ok(());
        }
        self.replace(owner)
    }
    pub fn replace(&self, owner: u64) -> io::Result<()> {
        let mut key = ERASED;
        while key == ERASED {
            key = self.random()?;
        }
        self.write(owner, &key)
    }
    /// Overwrites the key with an erased one.
    pub fn erase(&self, owner: u64) -> io::Result<()> {
        self.write(owner, &ERASED)
    }
    pub fn sync(&self) -> io::Result<()> {
        self.io.sync(&self.file)
    }
    /// The state of the file and the keys written since the last call. In this order, a purge the header counts is always among them.
    pub fn changes(&self) -> io::Result<(Header, BTreeSet<u64>)> {
        Ok((
            self.whole_header()?,
            std::mem::take(&mut self.changed.lock().unwrap()),
        ))
    }
    pub fn whole_header(&self) -> io::Result<Header> {
        self.header()?.ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "keys_damaged: {} is not a key file, or its beginning is damaged",
                    self.path.display()
                ),
            )
        })
    }

    /// Looks at every key up to `newest`, and returns the damaged ones. `unfinished` are being erased, so a crash may have
    /// left any of them, and the log's key, half written.
    pub fn check(&self, newest: u64, unfinished: &[u64]) -> io::Result<Vec<u64>> {
        let mut bad = Vec::new();
        self.each(newest, |owner, slot| {
            let excused = !unfinished.is_empty() && (owner == LOG || unfinished.contains(&owner));
            if !excused && matches!(slot, Slot::Empty | Slot::Damaged) {
                bad.push(owner);
            }
        })?;
        Ok(bad)
    }
    pub fn each(&self, newest: u64, mut visit: impl FnMut(u64, Slot)) -> io::Result<()> {
        let end = newest + 3;
        for first in (2..=end).step_by(MANY) {
            for (n, raw) in (first..=end).zip(self.block(first)?.as_chunks::<{ SLOT as usize }>().0)
            {
                let o = owner_at(n);
                visit(o, slot(o, raw));
            }
        }
        Ok(())
    }
    /// Many places at once, zeros past the end of the file.
    fn block(&self, first: u64) -> io::Result<Vec<u8>> {
        let (mut out, mut have) = (vec![0; MANY * SLOT as usize], 0);
        while have < out.len() {
            match self
                .file
                .read_at(&mut out[have..], first * SLOT + have as u64)?
            {
                0 => break,
                n => have += n,
            }
        }
        Ok(out)
    }
    /// Pages and facts the file has room for.
    pub fn owners(&self) -> io::Result<u64> {
        Ok((self.file.metadata()?.len() / SLOT).saturating_sub(4))
    }

    /// Makes `to` hold what this file holds: the keys that changed, or all. Only what differs is written, over what was there, so no erased
    /// key is left in a file that was replaced. The header goes last: until then the copy counts as behind.
    pub fn copy_to(
        &self,
        to: &Self,
        header: Header,
        changed: Option<&BTreeSet<u64>>,
    ) -> io::Result<()> {
        // A key that a crash cut short, and that no row uses yet, stays out. One that a row uses stops the brain from opening.
        let one = |owner: u64, new: &[u8; SLOT as usize], old: &[u8; SLOT as usize]| {
            if new != old && slot(owner, new) != Slot::Damaged {
                to.io.write(&to.file, place(owner), new)
            } else {
                Ok(())
            }
        };
        match changed {
            Some(all) => {
                for o in all {
                    one(*o, &self.raw(place(*o))?, &to.raw(place(*o))?)?;
                }
            }
            None => {
                for first in (2..self.owners()? + 4).step_by(MANY) {
                    let (new, old) = (self.block(first)?, to.block(first)?);
                    if new == old {
                        continue;
                    }
                    for (n, (new, old)) in (first..).zip(
                        new.as_chunks::<{ SLOT as usize }>()
                            .0
                            .iter()
                            .zip(old.as_chunks::<{ SLOT as usize }>().0),
                    ) {
                        one(owner_at(n), new, old)?;
                    }
                }
            }
        }
        to.sync()?;
        if to.header()? != Some(header) {
            to.set_header(header)?;
            to.sync()?;
        }
        Ok(())
    }
    /// A new file with the same keys, made beside its place and moved there whole.
    pub fn copy_new(&self, path: &Path, io: Arc<Io>, header: Header) -> io::Result<()> {
        let tmp = part(path);
        if tmp.exists() {
            Self::destroy(&tmp)?;
        }
        let to = Self {
            path: tmp.clone(),
            file: open_private(&tmp)?,
            io,
            random: File::open("/dev/null")?,
            changed: Mutex::default(),
        };
        self.copy_to(&to, header, None)?;
        std::fs::rename(&tmp, path)?;
        gbrain_wal::fs::sync_dir_strict(&parent(path)?)
    }
    /// Overwrites and removes the file. Blocks the filesystem has already let go of are out of reach.
    pub fn destroy(path: &Path) -> io::Result<()> {
        let file = File::options().write(true).open(path)?;
        let len = file.metadata()?.len();
        let zeros = vec![0; 1 << 20];
        for at in (0..len).step_by(zeros.len()) {
            file.write_all_at(&zeros[..zeros.len().min((len - at) as usize)], at)?;
        }
        file.sync_all()?;
        std::fs::remove_file(path)
    }
}

/// A brain's number, from the key that never changes.
pub fn brain_of(store: &Key) -> u128 {
    u128::from_be_bytes(
        Sha256::new_with_prefix(b"brain")
            .chain_update(store)
            .finalize()[..16]
            .try_into()
            .unwrap(),
    )
}
fn name(owner: u64) -> String {
    match owner {
        STORE => "the store".into(),
        LOG => "the log".into(),
        n => format!("page or fact {n}"),
    }
}
/// Where a key file is made before it is moved to its place. One that a crash left there holds keys.
pub fn part(path: &Path) -> PathBuf {
    let mut p = path.as_os_str().to_owned();
    p.push(".part");
    p.into()
}
pub fn parent(path: &Path) -> io::Result<PathBuf> {
    Ok(std::path::absolute(path)?
        .parent()
        .unwrap_or(Path::new("/"))
        .to_owned())
}

/// Key files of this brain in a folder, with how many purges each has seen.
pub fn found_in(folder: &Path, brain: u64) -> io::Result<Vec<(PathBuf, u64)>> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(folder)? {
        let path = entry?.path();
        if !path.is_file() {
            continue;
        }
        let Ok(file) = File::open(&path) else {
            continue;
        };
        let k = KeyFile {
            path: path.clone(),
            file,
            io: Arc::default(),
            random: File::open("/dev/null")?,
            changed: Mutex::default(),
        };
        if let Some(h) = k.header()?.filter(|h| h.brain == brain) {
            out.push((path, h.purges));
        }
    }
    Ok(out)
}
