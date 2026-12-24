//! Every write of the store and its log goes through here, so that tests can count it, stop it and take it back.

use redb::{BackendError, StorageBackend};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::atomic::{AtomicI64, AtomicU8, AtomicU64, Ordering::Relaxed};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex};

/// Counts what reaches the disk. For tests, `fail_after` makes every later write, resize or sync fail, as if the process had died there.
/// With `keep_unsynced` on, `power_loss` takes back writes that no sync has covered.
#[derive(Debug)]
pub struct Io {
    pub bytes: AtomicU64,
    pub writes: AtomicU64,
    pub syncs: AtomicU64,
    /// Starts at which redb had to walk the whole file to find what is free, which takes many minutes in a big one.
    pub walks: AtomicU64,
    pub fail_after: AtomicI64,
    /// The write that fails still leaves part of itself on the disk, as a full disk or a power loss can: 1 for all but its last eighth, 2 for its second half.
    pub tear: AtomicU8,
    /// Tells a test when a held commit is about to be synced, and waits for its answer.
    pub pause: Mutex<Option<(Sender<()>, Receiver<()>)>>,
    unsynced: Mutex<Option<Unsynced>>,
}

type Unsynced = HashMap<u64, (File, Vec<Undo>)>;
/// A write or resize that no sync has covered: the file's length before it, the bytes that were there, and those written, or the new length.
#[derive(Debug)]
struct Undo {
    len: u64,
    then: u64,
    offset: u64,
    was: Vec<u8>,
    new: Vec<u8>,
}

impl Default for Io {
    fn default() -> Self {
        Self {
            bytes: AtomicU64::new(0),
            writes: AtomicU64::new(0),
            syncs: AtomicU64::new(0),
            walks: AtomicU64::new(0),
            fail_after: AtomicI64::new(i64::MAX),
            tear: AtomicU8::new(0),
            pause: Mutex::default(),
            unsynced: Mutex::default(),
        }
    }
}

impl Io {
    fn step(&self) -> io::Result<()> {
        if self.fail_after.fetch_sub(1, Relaxed) <= 0 {
            self.fail_after.store(0, Relaxed);
            return Err(io::Error::other("injected stop"));
        }
        Ok(())
    }
    pub fn write(&self, file: &File, offset: u64, data: &[u8]) -> io::Result<()> {
        if let Err(e) = self.step() {
            let (half, most) = (data.len() / 2, data.len() / 8 * 7);
            match self.tear.swap(0, Relaxed) {
                1 => file.write_all_at(&data[..most], offset)?,
                2 => file.write_all_at(&data[half..], offset + half as u64)?,
                _ => {}
            }
            return Err(e);
        }
        self.remember(file, offset, data.len() as u64, data, 0)?;
        self.bytes.fetch_add(data.len() as u64, Relaxed);
        self.writes.fetch_add(1, Relaxed);
        file.write_all_at(data, offset)
    }
    pub fn sync(&self, file: &File) -> io::Result<()> {
        self.step()?;
        self.syncs.fetch_add(1, Relaxed);
        if let Some(all) = self.unsynced.lock().unwrap().as_mut() {
            all.remove(&file.metadata()?.ino());
        }
        file.sync_data()
    }
    /// Also after a file has grown or shrunk.
    pub fn sync_all(&self, file: &File) -> io::Result<()> {
        self.sync(file)?;
        file.sync_all()
    }
    /// Puts a whole file in place of another, or of none.
    pub fn put_in_place(&self, new: &Path, at: &Path) -> io::Result<()> {
        self.step()?;
        std::fs::rename(new, at)?;
        self.step()?;
        sync_dir(
            at.parent()
                .filter(|d| !d.as_os_str().is_empty())
                .unwrap_or(Path::new(".")),
        )
    }
    pub fn resize(&self, file: &File, len: u64) -> io::Result<()> {
        self.step()?;
        let old = file.metadata()?.len();
        self.remember(file, len.min(old), old.saturating_sub(len), &[], len)?;
        file.set_len(len)
    }
    pub fn keep_unsynced(&self) {
        *self.unsynced.lock().unwrap() = Some(HashMap::new());
    }
    fn remember(
        &self,
        file: &File,
        offset: u64,
        size: u64,
        new: &[u8],
        len: u64,
    ) -> io::Result<()> {
        if let Some(all) = self.unsynced.lock().unwrap().as_mut() {
            let m = file.metadata()?;
            let mut was = vec![
                0;
                usize::try_from(size.min(m.len().saturating_sub(offset)))
                    .expect("a 64-bit machine")
            ];
            file.read_exact_at(&mut was, offset)?;
            all.entry(m.ino())
                .or_insert((file.try_clone()?, Vec::new()))
                .1
                .push(Undo {
                    len: m.len(),
                    then: len,
                    offset,
                    was,
                    new: new.into(),
                });
        }
        Ok(())
    }
    /// Loses unsynced writes: `kept` picks those of each file that reached the disk, out of their number. A disk may write them in any order.
    pub fn power_loss(&self, mut kept: impl FnMut(usize) -> Vec<bool>) -> io::Result<usize> {
        let mut lost = 0;
        for (file, writes) in self
            .unsynced
            .lock()
            .unwrap()
            .take()
            .into_iter()
            .flatten()
            .map(|f| f.1)
        {
            for u in writes.iter().rev() {
                file.set_len(u.len)?;
                file.write_all_at(&u.was, u.offset)?;
            }
            for (u, kept) in writes.iter().zip(kept(writes.len())) {
                if kept {
                    if u.new.is_empty() {
                        file.set_len(u.then)?;
                    }
                    file.write_all_at(&u.new, u.offset)?;
                } else {
                    lost += 1;
                }
            }
        }
        Ok(lost)
    }
}

pub fn sync_dir(dir: &Path) -> io::Result<()> {
    File::open(dir)?.sync_all()
}

/// Only the brain's owner may open it.
pub fn open_private(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path)
}

/// The store's file, as redb uses it. A commit writes its pages, syncs, writes the header that makes them count, and syncs again. In a commit that
/// is held, everything from the first sync on is left for `finish`, so saves need not wait for the disk. Nothing else is written before that is done,
/// because until then the state before it is the one on disk, and its pages must stay.
#[derive(Debug)]
pub struct Backend {
    file: File,
    io: Arc<Io>,
    held: Mutex<Held>,
}
#[derive(Debug, Default)]
enum Held {
    #[default]
    No,
    /// The next sync isn't done, and what follows it is kept.
    Next,
    /// The header, once it has been written, and whether the commit is over.
    Kept(Vec<u8>, bool),
    /// A write or sync failed after redb had been told that it was done.
    Failed,
}

impl Backend {
    pub fn new(file: File, io: Arc<Io>) -> Self {
        Self {
            file,
            io,
            held: Mutex::default(),
        }
    }
    /// The commit that comes next is held.
    pub fn hold(&self) {
        let mut held = self.held.lock().unwrap();
        if matches!(*held, Held::No) {
            *held = Held::Next;
        }
    }
    /// The commit that was to be held didn't come.
    pub fn let_go(&self) {
        let mut held = self.held.lock().unwrap();
        if matches!(*held, Held::Next) {
            *held = Held::No;
        }
    }
    /// Does what was held, in the order redb asked for it. The commit is on disk once this returns.
    pub fn finish(&self) -> io::Result<()> {
        if matches!(*self.held.lock().unwrap(), Held::Kept(..)) {
            let pause = self.io.pause.lock().unwrap().take();
            if let Some((here, go_on)) = pause {
                let _ = here.send(());
                let _ = go_on.recv();
            }
        }
        self.settle(&mut self.held.lock().unwrap())
    }
    fn settle(&self, held: &mut Held) -> io::Result<()> {
        let header = match std::mem::replace(held, Held::Failed) {
            Held::No | Held::Next => None,
            Held::Kept(header, _) => Some(header),
            Held::Failed => return Err(io::Error::other("an earlier write failed")),
        };
        if let Some(header) = header {
            self.io.sync(&self.file)?;
            if !header.is_empty() {
                self.io.write(&self.file, 0, &header)?;
                self.io.sync(&self.file)?;
            }
        }
        *held = Held::No;
        Ok(())
    }
}

/// For redb and for the store.
#[derive(Clone, Debug)]
pub struct Shared(pub Arc<Backend>);

impl StorageBackend for Shared {
    fn len(&self) -> Result<u64, BackendError> {
        Ok(self.0.file.metadata()?.len())
    }
    fn read(&self, offset: u64, out: &mut [u8]) -> Result<(), BackendError> {
        if offset == 0 {
            self.0.finish()?;
        }
        Ok(self.0.file.read_exact_at(out, offset)?)
    }
    fn set_len(&self, len: u64) -> Result<(), BackendError> {
        let held = &mut *self.0.held.lock().unwrap();
        if !matches!(held, Held::Next) {
            self.0.settle(held)?;
        }
        Ok(self.0.io.resize(&self.0.file, len)?)
    }
    fn sync_data(&self) -> Result<(), BackendError> {
        let held = &mut *self.0.held.lock().unwrap();
        match held {
            Held::Next => *held = Held::Kept(Vec::new(), false),
            Held::Kept(header, over @ false) if !header.is_empty() => *over = true,
            _ => {
                self.0.settle(held)?;
                self.0.io.sync(&self.0.file)?;
            }
        }
        Ok(())
    }
    /// redb saves its whole free-page map with every durable commit, about 135 bytes for each MB of the file, and takes turns between
    /// a few places for it. Nearly all of it is what that place already holds, so only the blocks that differ are written.
    fn write(&self, offset: u64, data: &[u8]) -> Result<(), BackendError> {
        const BLOCK: usize = 4096;
        let Backend { file, io, held } = &*self.0;
        let held = &mut *held.lock().unwrap();
        match held {
            Held::Next => {}
            Held::Kept(header, false) if offset == 0 && header.is_empty() => {
                *header = data.to_vec();
                return Ok(());
            }
            _ => self.0.settle(held)?,
        }
        if data.len() < 16 * BLOCK {
            return Ok(io.write(file, offset, data)?);
        }
        let mut there = vec![0; data.len()];
        let mut have = 0;
        while have < there.len() {
            match file.read_at(&mut there[have..], offset + have as u64)? {
                0 => break,
                n => have += n,
            }
        }
        for (i, (new, old)) in data.chunks(BLOCK).zip(there.chunks(BLOCK)).enumerate() {
            if new != old || (i + 1) * BLOCK > have {
                io.write(file, offset + (i * BLOCK) as u64, new)?;
            }
        }
        Ok(())
    }
}
