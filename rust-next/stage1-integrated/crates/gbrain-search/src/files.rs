//! Every write to an index file goes through here, so tests can cut the power between any two of them.

use gbrain_contract::crc32c;
use gbrain_wal::fs::{sync_dir_strict, sync_file_strict};
use std::fs::{DirBuilder, File, OpenOptions, TryLockError};
use std::io::{self, ErrorKind};
use std::os::unix::fs::{DirBuilderExt, FileExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::Duration;

/// One change to the disk, as a `Watch` sees it just before it happens.
#[derive(Clone, Debug)]
pub enum Step<'a> {
    Create,
    Write { at: u64, data: &'a [u8] },
    Sync,
    Rename { to: &'a Path },
    Remove,
    SyncDir,
}

/// Sees every step first, and can fail it. `None` in production.
pub type Watch = Arc<dyn Fn(&Path, &Step) -> io::Result<()> + Send + Sync>;

/// One directory of index files.
#[derive(Clone)]
pub struct Dir {
    path: PathBuf,
    /// The directory that was at `path` when this was opened.
    this: Arc<File>,
    watch: Option<Watch>,
    written: Arc<AtomicU64>,
}

impl Dir {
    pub fn open(path: &Path, watch: Option<Watch>) -> io::Result<Self> {
        DirBuilder::new().recursive(true).mode(0o700).create(path)?;
        sync_dir_strict(path)?;
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            sync_dir_strict(parent)?;
        }
        Ok(Self { path: path.to_path_buf(), this: Arc::new(File::open(path)?), watch, written: Arc::default() })
    }

    /// Takes the directory until this and what it returns are dropped. Fails if it's taken, but not for what holds it a moment longer than it's open: a
    /// program that this one has just started, such as Git. There are two locks: nobody can delete the one on the directory itself, and on a network drive
    /// only the one on a file reaches other machines.
    pub fn lock(&self) -> io::Result<Handle> {
        let soon = |file: &File| {
            for _ in 1..20 {
                match file.try_lock() {
                    Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(10)),
                    done => return done,
                }
            }
            file.try_lock()
        };
        let lock = |file: &File| match soon(file) {
            Err(TryLockError::WouldBlock) => Err(io::Error::new(ErrorKind::ResourceBusy, format!("{} is already open, here or in another process", self.path.display()))),
            Err(TryLockError::Error(e)) => Err(e),
            Ok(()) => Ok(()),
        };
        lock(&self.this)?;
        let file = self.file("lock")?;
        lock(&file.file)?;
        Ok(file)
    }

    /// A directory inside this one, counted together with it.
    pub fn inside(&self, name: &str) -> io::Result<Self> {
        let mut dir = Self::open(&self.path.join(name), self.watch.clone())?;
        dir.written = self.written.clone();
        Ok(dir)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Bytes handed to the disk since `open`.
    pub fn written(&self) -> u64 {
        self.written.load(Relaxed)
    }

    fn step(&self, name: &str, step: &Step) -> io::Result<()> {
        match step {
            Step::Write { data, .. } => drop(self.written.fetch_add(data.len() as u64, Relaxed)),
            Step::Sync => {}
            // These go by name. If the directory was moved or deleted, another index can be at its place by now.
            _ => {
                let (now, this) = (std::fs::metadata(&self.path)?, self.this.metadata()?);
                if (now.dev(), now.ino()) != (this.dev(), this.ino()) {
                    return Err(io::Error::other(format!("{} was moved or deleted while it was open", self.path.display())));
                }
            }
        }
        self.watch.as_ref().map_or(Ok(()), |w| w(&self.path.join(name), step))
    }

    /// Opens a file, creating it if needed. Never follows a symbolic link.
    pub fn file(&self, name: &str) -> io::Result<Handle> {
        if !self.path.join(name).try_exists()? {
            self.step(name, &Step::Create)?;
        }
        let no_link = rustix::fs::OFlags::NOFOLLOW.bits() as i32;
        let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).mode(0o600).custom_flags(no_link).open(self.path.join(name))?;
        if !file.metadata()?.is_file() {
            return Err(io::Error::new(ErrorKind::InvalidInput, format!("{name} is not a regular file")));
        }
        Ok(Handle { dir: self.clone(), name: name.to_owned(), file })
    }

    /// How long a file is, without creating it: 0 if there is none.
    pub fn size(&self, name: &str) -> io::Result<u64> {
        match self.path.join(name).symlink_metadata() {
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(0),
            found => Ok(found?.len()),
        }
    }

    pub fn names(&self) -> io::Result<Vec<String>> {
        std::fs::read_dir(&self.path)?.map(|e| Ok(e?.file_name().to_string_lossy().into_owned())).collect()
    }

    pub fn remove(&self, name: &str) -> io::Result<()> {
        self.step(name, &Step::Remove)?;
        match std::fs::remove_file(self.path.join(name)) {
            Err(e) if e.kind() != ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    pub fn sync(&self) -> io::Result<()> {
        self.step("", &Step::SyncDir)?;
        sync_dir_strict(&self.path)
    }

    /// Replaces a small file in one step: after a crash it holds the old content or the new, never a mix.
    pub fn replace(&self, name: &str, data: &[u8]) -> io::Result<()> {
        let tmp = format!("{name}.tmp");
        self.remove(&tmp)?;
        let file = self.file(&tmp)?;
        file.write_at(data, 0)?;
        file.sync()?;
        self.rename(&tmp, name)?;
        self.sync()
    }

    /// `to` goes away if it's there. Not on disk until the next `sync`.
    pub fn rename(&self, from: &str, to: &str) -> io::Result<()> {
        self.step(from, &Step::Rename { to: &self.path.join(to) })?;
        std::fs::rename(self.path.join(from), self.path.join(to))
    }
}

pub struct Handle {
    dir: Dir,
    name: String,
    file: File,
}

impl Handle {
    pub fn size(&self) -> io::Result<u64> {
        Ok(self.file.metadata()?.len())
    }

    pub fn read_at(&self, buf: &mut [u8], at: u64) -> io::Result<()> {
        self.file.read_exact_at(buf, at)
    }

    /// Reads the file to its end and keeps nothing, so that the system has it in memory.
    pub fn read_ahead(&self) -> io::Result<()> {
        let (mut buf, mut at) = (vec![0; 1 << 20], 0);
        loop {
            match self.file.read_at(&mut buf, at) {
                Ok(0) => return Ok(()),
                Ok(n) => at += n as u64,
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
    }

    pub fn write_at(&self, data: &[u8], at: u64) -> io::Result<()> {
        self.dir.step(&self.name, &Step::Write { at, data })?;
        self.file.write_all_at(data, at)
    }

    pub fn sync(&self) -> io::Result<()> {
        self.dir.step(&self.name, &Step::Sync)?;
        sync_file_strict(&self.file)
    }
}

pub fn damaged(what: impl Into<String>) -> io::Error {
    io::Error::new(ErrorKind::InvalidData, what.into())
}

/// Whether a read failed because the file's content is gone: changed, cut short, or in a bad place on the disk.
pub fn unreadable(e: &io::Error) -> bool {
    matches!(e.kind(), ErrorKind::InvalidData | ErrorKind::UnexpectedEof) || e.raw_os_error() == Some(rustix::io::Errno::IO.raw_os_error())
}

/// Appends a checksum of everything before it.
pub fn seal(mut bytes: Vec<u8>) -> Vec<u8> {
    let sum = crc32c(&bytes);
    bytes.extend_from_slice(&sum.to_le_bytes());
    bytes
}

/// The bytes a `seal` covered, or `None` if they changed since.
pub fn unseal(bytes: &[u8]) -> Option<&[u8]> {
    let (body, sum) = bytes.split_last_chunk::<4>()?;
    (crc32c(body) == u32::from_le_bytes(*sum)).then_some(body)
}

pub fn u32_at(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(b[at..at + 4].try_into().unwrap())
}

pub fn u64_at(b: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(b[at..at + 8].try_into().unwrap())
}

pub fn f32_at(b: &[u8], at: usize) -> f32 {
    f32::from_bits(u32_at(b, at))
}
