//! The two files of the store: `records.redb` behind redb's backend trait here, and `keys.bin` in `keys.rs`.

use redb::{BackendError, StorageBackend};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::atomic::{AtomicI64, AtomicU8, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};

/// Counts what reaches the disk. For tests, `fail_after` makes every later write, resize or sync fail, as if the process had died there.
/// With `keep_unsynced` on, `power_loss` takes back writes that no sync has covered.
#[derive(Debug)]
pub struct Io {
    pub bytes: AtomicU64,
    pub writes: AtomicU64,
    pub syncs: AtomicU64,
    pub fail_after: AtomicI64,
    /// The write that fails still leaves part of itself on the disk, as a full disk or a power loss can: 1 for all but its last eighth, 2 for its second half.
    pub tear: AtomicU8,
    unsynced: Mutex<Option<Unsynced>>,
}

type Unsynced = HashMap<u64, (File, Vec<Undo>)>;
/// What a write replaced: the file's length before it, and the bytes that were there.
#[derive(Debug)]
struct Undo {
    len: u64,
    offset: u64,
    was: Vec<u8>,
}

impl Default for Io {
    fn default() -> Self {
        Self {
            bytes: AtomicU64::new(0),
            writes: AtomicU64::new(0),
            syncs: AtomicU64::new(0),
            fail_after: AtomicI64::new(i64::MAX),
            tear: AtomicU8::new(0),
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
        self.remember(file, offset, data.len() as u64)?;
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
    pub fn resize(&self, file: &File, len: u64) -> io::Result<()> {
        self.step()?;
        let old = file.metadata()?.len();
        self.remember(file, len.min(old), old.saturating_sub(len))?;
        file.set_len(len)
    }
    pub fn keep_unsynced(&self) {
        *self.unsynced.lock().unwrap() = Some(HashMap::new());
    }
    fn remember(&self, file: &File, offset: u64, size: u64) -> io::Result<()> {
        if let Some(all) = self.unsynced.lock().unwrap().as_mut() {
            let m = file.metadata()?;
            let mut was = vec![0; size.min(m.len().saturating_sub(offset)) as usize];
            file.read_exact_at(&mut was, offset)?;
            all.entry(m.ino())
                .or_insert((file.try_clone()?, Vec::new()))
                .1
                .push(Undo {
                    len: m.len(),
                    offset,
                    was,
                });
        }
        Ok(())
    }
    /// Loses unsynced writes: from each file, everything after a point that `cut` picks out of the number of its unsynced writes.
    pub fn power_loss(&self, mut cut: impl FnMut(usize) -> usize) -> io::Result<usize> {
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
            for u in writes.iter().skip(cut(writes.len())).rev() {
                file.set_len(u.len)?;
                file.write_all_at(&u.was, u.offset)?;
                lost += 1;
            }
        }
        Ok(lost)
    }
}

pub fn open_private(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path)
}

#[derive(Debug)]
pub struct Backend {
    pub file: File,
    pub io: Arc<Io>,
}

impl StorageBackend for Backend {
    fn len(&self) -> Result<u64, BackendError> {
        Ok(self.file.metadata()?.len())
    }
    fn read(&self, offset: u64, out: &mut [u8]) -> Result<(), BackendError> {
        Ok(self.file.read_exact_at(out, offset)?)
    }
    fn set_len(&self, len: u64) -> Result<(), BackendError> {
        Ok(self.io.resize(&self.file, len)?)
    }
    fn sync_data(&self) -> Result<(), BackendError> {
        Ok(self.io.sync(&self.file)?)
    }
    /// redb saves its whole free-page map with every durable commit, about 135 bytes for each MB of the file, and takes turns between
    /// a few places for it. Nearly all of it is what that place already holds, so only the blocks that differ are written.
    fn write(&self, offset: u64, data: &[u8]) -> Result<(), BackendError> {
        const BLOCK: usize = 4096;
        if data.len() < 16 * BLOCK {
            return Ok(self.io.write(&self.file, offset, data)?);
        }
        let mut there = vec![0; data.len()];
        let mut have = 0;
        while have < there.len() {
            match self
                .file
                .read_at(&mut there[have..], offset + have as u64)?
            {
                0 => break,
                n => have += n,
            }
        }
        for (i, (new, old)) in data.chunks(BLOCK).zip(there.chunks(BLOCK)).enumerate() {
            if new != old || (i + 1) * BLOCK > have {
                self.io
                    .write(&self.file, offset + (i * BLOCK) as u64, new)?;
            }
        }
        Ok(())
    }
}
