//! The redb implementation of `Kv`. This is the only file that names redb types.
//!
//! All records live in one redb table, `kv`, keyed by the store's byte keys. The commit sequence is
//! kept under key `M\0seq` and is bumped inside every write transaction, so it commits atomically
//! with the records it counts.

use crate::error::{
    READ_ONLY_TRANSACTION, Result, STORE_CLOSED, STORE_CORRUPT, STORE_IO, STORE_LOCKED, StoreError,
};
use crate::kv::{FileBackend, Kv, KvRead, KvWrite};
use redb::{
    Database, DatabaseError, Durability, MultimapTableHandle, ReadOnlyDatabase, ReadTransaction,
    ReadableDatabase, ReadableTable, StorageBackend, TableDefinition, TableHandle,
    WriteTransaction,
};
use std::path::Path;
use std::sync::Arc;

const TABLE: TableDefinition<&[u8], &[u8]> = TableDefinition::new("kv");
/// The commit sequence. It sorts just before the store's id counters (`M` + `next_...`), which
/// every commit that creates a record also writes, so such a commit changes one B-tree leaf for
/// both instead of two. No store key equals it: a store meta key is `M` and a name, and no name
/// starts with byte 0. Puts and scans treat it as reserved, like every key that starts with byte 0.
const SEQ_KEY: &[u8] = b"M\0seq";
/// Where record files written before store format 3 keep the commit sequence. The first commit
/// on such a file (the format upgrade) moves it to `SEQ_KEY` in the same transaction, so a crash
/// never leaves an older build a file whose sequence it cannot find.
const LEGACY_SEQ_KEY: &[u8] = b"\0seq";

fn map<E: Into<redb::Error>>(error: E) -> StoreError {
    match error.into() {
        redb::Error::DatabaseAlreadyOpen => StoreError::new(
            STORE_LOCKED,
            "another handle or process already has this brain open",
        ),
        redb::Error::Corrupted(why) => StoreError::new(
            STORE_CORRUPT,
            format!("the record file failed its integrity check: {why}"),
        ),
        redb::Error::DatabaseClosed => StoreError::new(STORE_CLOSED, "the record file is closed"),
        redb::Error::RepairAborted => StoreError::new(
            STORE_IO,
            "the record file was not closed cleanly and a read-only open does not repair it; open it once for writing first",
        ),
        other => StoreError::io(format!("record store: {other}")),
    }
}

/// Adapts a `FileBackend` to redb's backend trait.
#[derive(Debug)]
struct Backend(Box<dyn FileBackend>);

impl StorageBackend for Backend {
    fn len(&self) -> std::io::Result<u64> {
        self.0.size()
    }
    fn read(&self, offset: u64, out: &mut [u8]) -> std::io::Result<()> {
        self.0.read_at(offset, out)
    }
    fn set_len(&self, len: u64) -> std::io::Result<()> {
        self.0.set_len(len)
    }
    fn sync_data(&self) -> std::io::Result<()> {
        self.0.sync()
    }
    fn write(&self, offset: u64, data: &[u8]) -> std::io::Result<()> {
        self.0.write_at(offset, data)
    }
}

pub struct RedbKv {
    db: Arc<Database>,
}

impl RedbKv {
    /// Opens (creating if absent) the record file at `path`. A second open of the same file,
    /// from any process, fails with `store_locked`.
    pub fn open_path(path: &Path) -> Result<Self> {
        let db = Database::builder().create(path).map_err(map)?;
        Self::init(db)
    }

    /// Opens the record file at `path` only if it is there: never creates it (`store_missing`
    /// when it is absent), so a store moved away during an open is not replaced.
    pub fn open_existing_path(path: &Path) -> Result<Self> {
        if !path.is_file() {
            return Err(StoreError::new(
                crate::error::STORE_MISSING,
                format!("{} is not there; nothing was created", path.display()),
            ));
        }
        let db = Database::builder().open(path).map_err(|e| {
            if path.is_file() {
                map(e)
            } else {
                StoreError::new(
                    crate::error::STORE_MISSING,
                    format!(
                        "{} went away during the open; nothing was created",
                        path.display()
                    ),
                )
            }
        })?;
        Self::init(db)
    }

    /// Opens the record file at `path` for writing only while the path still names the file `id` names, the file the
    /// look of an open that keeps the format number read ([`RecordsSnapshot::file_id`]): `None`, with nothing written,
    /// when another file is in its place, none is, or the file has no byte left ([`open_checked`]). Errors as
    /// [`RedbKv::open_existing_path`].
    pub(crate) fn open_kept_path(path: &Path, id: FileId) -> Result<Option<Self>> {
        let Some(file) = open_same(path, id, true).map_err(|e| map(DatabaseError::from(e)))? else {
            return Ok(None);
        };
        let Some(db) = open_checked(file).map_err(map)? else {
            return Ok(None);
        };
        Self::init(db).map(Some)
    }

    /// Opens (creating if absent) a database on any byte file.
    pub fn open_backend(backend: Box<dyn FileBackend>) -> Result<Self> {
        let db = Database::builder()
            .create_with_backend(Backend(backend))
            .map_err(map)?;
        Self::init(db)
    }

    fn init(db: Database) -> Result<Self> {
        // The table exists from the first open, so a snapshot never has to create it. This
        // commit is not counted in the commit sequence.
        let exists = db.begin_read().map_err(map)?.open_table(TABLE).is_ok();
        if !exists {
            let tx = db.begin_write().map_err(map)?;
            tx.open_table(TABLE).map_err(map)?;
            tx.commit().map_err(map)?;
        }
        Ok(Self { db: Arc::new(db) })
    }
}

/// The record file opened only to read (`Store::open_dir_read_only`). redb takes no write lock,
/// runs no recovery and commits nothing on close, so the file keeps every byte; a plain
/// `RedbKv` open commits redb's allocator state when it closes, even when nothing was written.
/// Every write is refused with `read_only_transaction`.
pub struct RedbReadOnlyKv {
    db: ReadOnlyDatabase,
}

impl RedbReadOnlyKv {
    /// Opens the existing record file at `path`. Errors: `store_io` when the file is missing,
    /// cannot be read or was not closed cleanly, `store_locked` when a writable handle has it
    /// open, `store_corrupt`.
    pub fn open_path(path: &Path) -> Result<Self> {
        if !path.exists() {
            return Err(StoreError::new(
                STORE_IO,
                format!("{} holds no record file to read", path.display()),
            ));
        }
        let db = Database::builder().open_read_only(path).map_err(map)?;
        Ok(Self { db })
    }

    /// [`open_path`](Self::open_path), but a record file that was not closed cleanly is first repaired by one
    /// writable open of the file that runs no transaction (redb's own recovery: no record and no format number
    /// changes), then opened read-only. Errors as `open_path`, and `store_locked` while another handle has it open.
    pub fn open_path_recovering(path: &Path) -> Result<Self> {
        if path.exists() {
            match Database::builder().open_read_only(path) {
                Ok(db) => return Ok(Self { db }),
                Err(redb::DatabaseError::RepairAborted) => {
                    drop(Database::builder().open(path).map_err(map)?);
                }
                Err(_) => {}
            }
        }
        Self::open_path(path)
    }
}

impl Kv for RedbReadOnlyKv {
    fn snapshot(&self) -> Result<Box<dyn KvRead>> {
        let tx = self.db.begin_read().map_err(map)?;
        Ok(Box::new(Snapshot { tx }))
    }

    fn versioned_snapshot(&self) -> Result<(Box<dyn KvRead + Send>, u64)> {
        versioned(self.db.begin_read().map_err(map)?)
    }

    fn begin_write(&self) -> Result<Box<dyn KvWrite>> {
        Err(StoreError::new(
            READ_ONLY_TRANSACTION,
            "this brain was opened read-only; nothing was written",
        ))
    }

    fn is_read_only(&self) -> bool {
        true
    }

    fn version(&self) -> Result<u64> {
        let snapshot = Snapshot {
            tx: self.db.begin_read().map_err(map)?,
        };
        Ok(read_seq(&mut |key| snapshot.get(key))?.0)
    }
}

/// A new record file that the store snapshot copy fills (`snapshot.rs`). It is the one writer of
/// a file nothing else has open, so it writes keys the `KvWrite` rules refuse to a store (the
/// copy carries the source's commit sequence over as it is) and skips the per-commit sequence
/// bump. Batches commit without a sync; `finish` writes the sequence and syncs once, so a file
/// that never reached `finish` is not a snapshot.
pub struct RedbSink {
    db: Database,
}

impl RedbSink {
    /// Creates the record file at `path`; refuses a path that already holds one.
    pub fn create_path(path: &Path) -> Result<Self> {
        if path.exists() {
            return Err(StoreError::invalid(format!(
                "{} already exists; a snapshot never writes over a file",
                path.display()
            )));
        }
        Self::init(Database::builder().create(path).map_err(map)?)
    }

    /// Creates a record file on any byte file: the seam for fault-injection tests.
    pub fn create_backend(backend: Box<dyn FileBackend>) -> Result<Self> {
        Self::init(
            Database::builder()
                .create_with_backend(Backend(backend))
                .map_err(map)?,
        )
    }

    fn init(db: Database) -> Result<Self> {
        let tx = db.begin_write().map_err(map)?;
        tx.open_table(TABLE).map_err(map)?;
        tx.commit().map_err(map)?;
        Ok(Self { db })
    }

    /// Adds `entries`, in one transaction that is not synced. A key the adapter keeps for itself
    /// is refused.
    pub fn put_batch(&self, entries: &[(Vec<u8>, Vec<u8>)]) -> Result<()> {
        let mut tx = self.db.begin_write().map_err(map)?;
        tx.set_durability(Durability::None)
            .map_err(|e| StoreError::io(format!("record store: {e}")))?;
        {
            let mut table = tx.open_table(TABLE).map_err(map)?;
            for (key, value) in entries {
                reject_reserved(key)?;
                table
                    .insert(key.as_slice(), value.as_slice())
                    .map_err(map)?;
            }
        }
        tx.commit().map_err(map)?;
        Ok(())
    }

    /// Writes the commit sequence `version`, syncs every earlier batch with it and closes the
    /// file cleanly.
    pub fn finish(self, version: u64) -> Result<()> {
        let mut tx = self.db.begin_write().map_err(map)?;
        tx.set_durability(Durability::Immediate)
            .map_err(|e| StoreError::io(format!("record store: {e}")))?;
        tx.open_table(TABLE)
            .map_err(map)?
            .insert(SEQ_KEY, version.to_be_bytes().as_slice())
            .map_err(map)?;
        tx.commit().map_err(map)?;
        drop(self.db);
        Ok(())
    }
}

/// Reads one record from the file at `path` without changing a byte of it: no lock is taken
/// for writing, no recovery runs and nothing is committed on close (a plain open commits redb's
/// allocator state when it closes). `None` when the file is missing, needs recovery, is open
/// elsewhere or cannot be read this way; the caller then opens it normally and gets that
/// open's own answer.
pub fn peek(path: &Path, key: &[u8]) -> Option<Vec<u8>> {
    if !path.exists() {
        return None;
    }
    let db = Database::builder().open_read_only(path).ok()?;
    let tx = db.begin_read().ok()?;
    let table = tx.open_table(TABLE).ok()?;
    let value = table.get(key).ok()??;
    Some(value.value().to_vec())
}

/// What an open that keeps the format number reads of a record file before it opens the file for writing
/// (`Store::open_dir_in`): one look that changes no record. A file a crash left open gets redb's recovery first (one
/// writable open that runs no transaction: it rewrites pages, never a record), as `RedbReadOnlyKv::open_path_recovering`.
pub(crate) enum RecordsLook {
    /// No record file.
    Missing,
    /// A record file with no byte (a crash before redb wrote its header).
    NoBytes,
    /// Another handle or process has the file open.
    Locked,
    /// A file redb does not read as a record file, and why.
    Unreadable(String),
    /// The file, read in one read transaction (boxed: it holds the open database).
    Read(Box<RecordsSnapshot>),
}

/// One read transaction on a record file ([`look`]). The records are read through [`RecordsSnapshot::records`]; the
/// commit sequence and the keys a scan never reaches through [`RecordsSnapshot::sequence`] and
/// [`RecordsSnapshot::holds_entries`].
pub(crate) struct RecordsSnapshot {
    // Declared before the database, so it ends first.
    snapshot: Option<Snapshot>,
    other_tables: Vec<String>,
    _db: LookHandle,
    file: FileId,
}

/// The open database a look reads through: read-only, or the writable handle that ran redb's recovery on a file a
/// writer left without closing it ([`look_recovered`]), kept open so no other writer reaches the file before the read.
enum LookHandle {
    ReadOnly(ReadOnlyDatabase),
    Recovered(Database),
}

impl LookHandle {
    fn begin_read(&self) -> std::result::Result<ReadTransaction, redb::TransactionError> {
        match self {
            LookHandle::ReadOnly(db) => db.begin_read(),
            LookHandle::Recovered(db) => db.begin_read(),
        }
    }
}

impl RecordsSnapshot {
    /// The records, or `None` when the file has no record table yet (redb wrote its header, the store its first open not).
    pub(crate) fn records(&self) -> Option<&dyn KvRead> {
        self.snapshot.as_ref().map(|s| s as &dyn KvRead)
    }

    /// The tables the file holds besides the record table: a record file has none.
    pub(crate) fn other_tables(&self) -> &[String] {
        &self.other_tables
    }

    /// The commit sequence (0 with no record table, or none stored). `store_corrupt` when it does not decode.
    pub(crate) fn sequence(&self) -> Result<u64> {
        match &self.snapshot {
            Some(s) => Ok(read_seq(&mut |key| s.get(key))?.0),
            None => Ok(0),
        }
    }

    /// The file the look read: an open that keeps the format number opens the record file for writing only while its
    /// path still names this file ([`RedbKv::open_kept_path`]).
    pub(crate) fn file_id(&self) -> FileId {
        self.file
    }

    /// Whether the file holds any entry besides the commit sequence (see [`KvRead::holds_entries`]).
    pub(crate) fn holds_entries(&self) -> Result<bool> {
        match &self.snapshot {
            Some(s) => s.holds_entries(),
            None => Ok(false),
        }
    }
}

/// The look for a file that redb does not open read-only with error `e`: `Locked` when another handle holds it.
fn look_error(e: DatabaseError) -> RecordsLook {
    match e {
        DatabaseError::DatabaseAlreadyOpen | DatabaseError::LockProtocolMismatch => {
            RecordsLook::Locked
        }
        e => RecordsLook::Unreadable(e.to_string()),
    }
}

/// Which file a path named when it was opened: its device and inode number. Off Unix every file reads as the same one,
/// so there an open by path is not checked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FileId(u64, u64);

impl FileId {
    fn of(file: &std::fs::File) -> std::io::Result<FileId> {
        let meta = file.metadata()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Ok(FileId(meta.dev(), meta.ino()))
        }
        #[cfg(not(unix))]
        {
            let _ = meta;
            Ok(FileId(0, 0))
        }
    }
}

/// Opens the file at `path` (to read and write when `write`, as redb's writable open does) only when the path still names
/// the file `id` names and that file holds bytes: `None` when another file is in its place, none is, or it has no byte
/// (so redb never sets up a new database in it). Each call opens the file anew, so no two redb handles share a lock.
/// Nothing is written.
fn open_same(path: &Path, id: FileId, write: bool) -> std::io::Result<Option<std::fs::File>> {
    let file = match std::fs::OpenOptions::new()
        .read(true)
        .write(write)
        .open(path)
    {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let same = FileId::of(&file)? == id && file.metadata()?.len() > 0;
    Ok(same.then_some(file))
}

/// A read-only open of the record file at `path` while it is still the file the look opened first (`id`): `None` when
/// another file is in its place ([`open_same`]).
fn open_read_only_same(
    path: &Path,
    id: FileId,
) -> std::result::Result<Option<ReadOnlyDatabase>, DatabaseError> {
    let Some(file) = open_same(path, id, false)? else {
        return Ok(None);
    };
    let backend = redb::backends::FileBackend::new(file)?;
    Database::builder()
        .open_read_only_with_backend(backend)
        .map(Some)
}

/// redb's backend on the record file the look checked: it never lets redb set up a new database in the file. When the file
/// has no byte as redb reads its length (a restore emptied it in place), redb's open fails before it writes, as its open
/// of an existing file does, and `emptied` says so.
#[derive(Debug)]
struct CheckedFile {
    file: redb::backends::FileBackend,
    emptied: Arc<std::sync::atomic::AtomicBool>,
}

impl StorageBackend for CheckedFile {
    fn len(&self) -> std::io::Result<u64> {
        let len = self.file.len()?;
        if len == 0 {
            self.emptied
                .store(true, std::sync::atomic::Ordering::SeqCst);
            return Err(std::io::Error::other(
                "the record file has no byte left; no database was set up in it",
            ));
        }
        Ok(len)
    }
    fn read(&self, offset: u64, out: &mut [u8]) -> std::io::Result<()> {
        self.file.read(offset, out)
    }
    fn set_len(&self, len: u64) -> std::io::Result<()> {
        self.file.set_len(len)
    }
    fn sync_data(&self) -> std::io::Result<()> {
        self.file.sync_data()
    }
    fn write(&self, offset: u64, data: &[u8]) -> std::io::Result<()> {
        self.file.write(offset, data)
    }
    fn close(&self) -> std::io::Result<()> {
        self.file.close()
    }
    fn try_lock_range(
        &self,
        start: std::ops::Bound<u64>,
        end: std::ops::Bound<u64>,
    ) -> std::result::Result<bool, redb::BackendError> {
        self.file.try_lock_range(start, end)
    }
    fn try_lock_shared_range(
        &self,
        start: std::ops::Bound<u64>,
        end: std::ops::Bound<u64>,
    ) -> std::result::Result<bool, redb::BackendError> {
        self.file.try_lock_shared_range(start, end)
    }
    fn lock_range(
        &self,
        start: std::ops::Bound<u64>,
        end: std::ops::Bound<u64>,
    ) -> std::result::Result<(), redb::BackendError> {
        self.file.lock_range(start, end)
    }
    fn lock_shared_range(
        &self,
        start: std::ops::Bound<u64>,
        end: std::ops::Bound<u64>,
    ) -> std::result::Result<(), redb::BackendError> {
        self.file.lock_shared_range(start, end)
    }
    fn unlock_range(
        &self,
        start: std::ops::Bound<u64>,
        end: std::ops::Bound<u64>,
    ) -> std::result::Result<(), redb::BackendError> {
        self.file.unlock_range(start, end)
    }
    fn query_lock_range(
        &self,
        start: std::ops::Bound<u64>,
        end: std::ops::Bound<u64>,
    ) -> std::result::Result<bool, redb::BackendError> {
        self.file.query_lock_range(start, end)
    }
}

/// redb's writable open of `file`, the record file the look checked ([`open_same`]), that never sets up a new database in
/// it ([`CheckedFile`]): `None`, with nothing written, when the file has no byte left by the time redb reads its length.
fn open_checked(file: std::fs::File) -> std::result::Result<Option<Database>, DatabaseError> {
    #[cfg(test)]
    if let Some(hook) = AFTER_SAME_FILE_CHECK.with(|h| h.borrow_mut().take()) {
        hook();
    }
    let emptied = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let backend = CheckedFile {
        file: redb::backends::FileBackend::new(file)?,
        emptied: emptied.clone(),
    };
    match Database::builder().create_with_backend(backend) {
        Ok(db) => Ok(Some(db)),
        Err(_) if emptied.load(std::sync::atomic::Ordering::SeqCst) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Opens a file that a writer left without closing it (redb's `RepairAborted` on a read-only open): one writable open
/// runs redb's recovery, and the look reads through that same handle (no transaction writes), so a writer that opens the
/// file after the recovery cannot leave it for recovery again before the read. The recovery opens the file only while
/// `path` still names the file the look opened (`id`); `None` when another file is in its place or the file has no byte
/// left ([`open_checked`]): the open then reads `FORMAT` and looks again from the start, so a file a restore renames
/// into place is never opened for writing before its `FORMAT` is read.
fn look_recovered(path: &Path, id: FileId) -> std::result::Result<Option<LookHandle>, RecordsLook> {
    #[cfg(test)]
    if let Some(hook) = BEFORE_LOOK_RECOVERY.with(|h| h.borrow_mut().take()) {
        hook();
    }
    let file = match open_same(path, id, true) {
        Ok(Some(file)) => file,
        Ok(None) => return Ok(None),
        Err(e) => return Err(look_error(e.into())),
    };
    let db = match open_checked(file) {
        Ok(Some(db)) => db,
        Ok(None) => return Ok(None),
        Err(e) => return Err(look_error(e)),
    };
    #[cfg(test)]
    if let Some(hook) = AFTER_LOOK_RECOVERY.with(|h| h.borrow_mut().take()) {
        hook();
    }
    Ok(Some(LookHandle::Recovered(db)))
}

#[cfg(test)]
thread_local! {
    /// Runs once in [`look`] after the first read-only open failed and before the second: the seam a test uses to stop
    /// the writer that held the file, as a crash does.
    pub(crate) static BEFORE_LOOK_RETRY: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
    /// Runs once in [`look`] after a read-only open met redb's `RepairAborted` and before the open that runs redb's
    /// recovery: the seam a test uses to stand for a restore that puts another file in place in between.
    pub(crate) static BEFORE_LOOK_RECOVERY: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
    /// Runs once in [`look`] after the open that runs redb's recovery and before the look reads the file: the seam a test
    /// uses to stand for a writer that opens the recovered file and crashes again.
    /// Runs once after an open of the record file the look checked found it still that file, with bytes ([`open_same`]),
    /// and before redb opens it for writing (the look's recovery, or the kept writable open): the seam a test uses to
    /// stand for a restore that empties the file in place in between.
    pub(crate) static AFTER_SAME_FILE_CHECK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
    pub(crate) static AFTER_LOOK_RECOVERY: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

/// Reads the record file at `path` in one read transaction (see [`RecordsLook`]). `store_io` when the file cannot be
/// read at all (its metadata, or opening it). Every open of the look is of the one file it opened first: `None`, with
/// nothing written, when another file takes that file's place during the look (or a restore empties it before the
/// recovery). The caller then reads `FORMAT` again before it looks at the new file (`Store::open_dir_in`).
pub(crate) fn look(path: &Path) -> Result<Option<RecordsLook>> {
    let meta = match std::fs::metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Some(RecordsLook::Missing));
        }
        Err(e) => return Err(StoreError::io(format!("reading {}: {e}", path.display()))),
    };
    if !meta.is_file() {
        return Ok(Some(RecordsLook::Unreadable("it is not a file".into())));
    }
    if meta.len() == 0 {
        return Ok(Some(RecordsLook::NoBytes));
    }
    let io = |e: std::io::Error| StoreError::io(format!("reading {}: {e}", path.display()));
    let id = FileId::of(&std::fs::File::open(path).map_err(io)?).map_err(io)?;
    let opened = match open_read_only_same(path, id) {
        Ok(db) => Ok(db.map(LookHandle::ReadOnly)),
        Err(DatabaseError::RepairAborted) => look_recovered(path, id),
        Err(_) => {
            #[cfg(test)]
            if let Some(hook) = BEFORE_LOOK_RETRY.with(|h| h.borrow_mut().take()) {
                hook();
            }
            // Once more: the writer whose lock failed the first open may have stopped since, also without closing the
            // file (a crash), which leaves it for redb's recovery as above, not damaged.
            match open_read_only_same(path, id) {
                Ok(db) => Ok(db.map(LookHandle::ReadOnly)),
                Err(DatabaseError::RepairAborted) => look_recovered(path, id),
                Err(e) => Err(look_error(e)),
            }
        }
    };
    let db = match opened {
        Ok(Some(db)) => db,
        Ok(None) => return Ok(None),
        Err(look) => return Ok(Some(look)),
    };
    let tx = match db.begin_read() {
        Ok(tx) => tx,
        Err(e) => return Ok(Some(RecordsLook::Unreadable(e.to_string()))),
    };
    let mut other_tables = Vec::new();
    let mut has_table = false;
    match tx.list_tables() {
        Ok(tables) => {
            for table in tables {
                if table.name() == TABLE.name() {
                    has_table = true;
                } else {
                    other_tables.push(table.name().to_string());
                }
            }
        }
        Err(e) => return Ok(Some(RecordsLook::Unreadable(e.to_string()))),
    }
    match tx.list_multimap_tables() {
        Ok(tables) => other_tables.extend(tables.map(|t| t.name().to_string())),
        Err(e) => return Ok(Some(RecordsLook::Unreadable(e.to_string()))),
    }
    // A record table of other key or value types is not this store's.
    if has_table && let Err(e) = tx.open_table(TABLE) {
        return Ok(Some(RecordsLook::Unreadable(e.to_string())));
    }
    Ok(Some(RecordsLook::Read(Box::new(RecordsSnapshot {
        snapshot: has_table.then_some(Snapshot { tx }),
        other_tables,
        _db: db,
        file: id,
    }))))
}

/// Whether `table` holds any entry besides the commit sequence: every key, also those a scan never reaches.
fn table_holds_entries(table: &impl ReadableTable<&'static [u8], &'static [u8]>) -> Result<bool> {
    for item in table.iter().map_err(map)? {
        let (key, _) = item.map_err(map)?;
        if key.value() != SEQ_KEY && key.value() != LEGACY_SEQ_KEY {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Reads one record by key, from whichever transaction the caller holds.
type KeyLookup<'a> = dyn FnMut(&[u8]) -> Result<Option<Vec<u8>>> + 'a;

/// Reads the commit sequence through `get`, from `SEQ_KEY` or, in a file not yet written by this
/// build, from `LEGACY_SEQ_KEY`. Returns the sequence and whether it came from the legacy key.
fn read_seq(get: &mut KeyLookup<'_>) -> Result<(u64, bool)> {
    if let Some(bytes) = get(SEQ_KEY)? {
        return Ok((decode_seq(&bytes)?, false));
    }
    match get(LEGACY_SEQ_KEY)? {
        Some(bytes) => Ok((decode_seq(&bytes)?, true)),
        None => Ok((0, false)),
    }
}

fn scan_table(
    table: &impl ReadableTable<&'static [u8], &'static [u8]>,
    start: &[u8],
    end: &[u8],
    reverse: bool,
    f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
) -> Result<()> {
    // Keys that start with 0x00 are the adapter's own; a scan never reaches them.
    let start = if start.first().is_none_or(|b| *b == 0) {
        &[1u8][..]
    } else {
        start
    };
    if start >= end {
        return Ok(());
    }
    let range = table.range::<&[u8]>(start..end).map_err(map)?;
    if reverse {
        for item in range.rev() {
            let (k, v) = item.map_err(map)?;
            if k.value() != SEQ_KEY && !f(k.value(), v.value()) {
                break;
            }
        }
    } else {
        for item in range {
            let (k, v) = item.map_err(map)?;
            if k.value() != SEQ_KEY && !f(k.value(), v.value()) {
                break;
            }
        }
    }
    Ok(())
}

/// Refuses a key the adapter keeps for itself (`OccKv` applies the same rule to its writes).
pub(crate) fn reject_reserved(key: &[u8]) -> Result<()> {
    if key.first() == Some(&0) || key == SEQ_KEY {
        return Err(StoreError::invalid(
            "keys starting with byte 0, and the commit sequence key, are reserved",
        ));
    }
    Ok(())
}

fn decode_seq(bytes: &[u8]) -> Result<u64> {
    let array: [u8; 8] = bytes
        .try_into()
        .map_err(|_| StoreError::new(STORE_CORRUPT, "the commit sequence record is malformed"))?;
    Ok(u64::from_be_bytes(array))
}

struct Snapshot {
    tx: ReadTransaction,
}

impl KvRead for Snapshot {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        let table = self.tx.open_table(TABLE).map_err(map)?;
        let value = table.get(key).map_err(map)?;
        Ok(value.map(|guard| guard.value().to_vec()))
    }

    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        let table = self.tx.open_table(TABLE).map_err(map)?;
        scan_table(&table, start, end, reverse, f)
    }

    fn holds_entries(&self) -> Result<bool> {
        table_holds_entries(&self.tx.open_table(TABLE).map_err(map)?)
    }
}

struct Writer {
    tx: WriteTransaction,
}

impl KvRead for Writer {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        let table = self.tx.open_table(TABLE).map_err(map)?;
        let value = table.get(key).map_err(map)?;
        Ok(value.map(|guard| guard.value().to_vec()))
    }

    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        let table = self.tx.open_table(TABLE).map_err(map)?;
        scan_table(&table, start, end, reverse, f)
    }

    fn holds_entries(&self) -> Result<bool> {
        table_holds_entries(&self.tx.open_table(TABLE).map_err(map)?)
    }
}

impl KvWrite for Writer {
    fn put(&mut self, key: &[u8], value: &[u8]) -> Result<()> {
        reject_reserved(key)?;
        let mut table = self.tx.open_table(TABLE).map_err(map)?;
        table.insert(key, value).map_err(map)?;
        Ok(())
    }

    fn delete(&mut self, key: &[u8]) -> Result<()> {
        reject_reserved(key)?;
        let mut table = self.tx.open_table(TABLE).map_err(map)?;
        table.remove(key).map_err(map)?;
        Ok(())
    }

    fn commit(mut self: Box<Self>) -> Result<u64> {
        let start = std::time::Instant::now();
        let next = {
            let mut table = self.tx.open_table(TABLE).map_err(map)?;
            let (current, legacy) = read_seq(&mut |key| {
                Ok(table
                    .get(key)
                    .map_err(map)?
                    .map(|guard| guard.value().to_vec()))
            })?;
            if legacy {
                table.remove(LEGACY_SEQ_KEY).map_err(map)?;
            }
            let next = current + 1;
            table
                .insert(SEQ_KEY, next.to_be_bytes().as_slice())
                .map_err(map)?;
            next
        };
        self.tx
            .set_durability(Durability::Immediate)
            .map_err(|e| StoreError::io(format!("record store: {e}")))?;
        let redb_start = std::time::Instant::now();
        self.tx.commit().map_err(map)?;
        crate::commit_profile::note_commit(start, redb_start);
        Ok(next)
    }
}

/// A read transaction as a snapshot that can move to another thread, with the commit sequence it
/// sees (read from inside the snapshot, so the two always agree).
fn versioned(tx: ReadTransaction) -> Result<(Box<dyn KvRead + Send>, u64)> {
    let snapshot = Snapshot { tx };
    let (version, _) = read_seq(&mut |key| snapshot.get(key))?;
    Ok((Box::new(snapshot), version))
}

impl Kv for RedbKv {
    fn snapshot(&self) -> Result<Box<dyn KvRead>> {
        let tx = self.db.begin_read().map_err(map)?;
        Ok(Box::new(Snapshot { tx }))
    }

    fn versioned_snapshot(&self) -> Result<(Box<dyn KvRead + Send>, u64)> {
        versioned(self.db.begin_read().map_err(map)?)
    }

    fn begin_write(&self) -> Result<Box<dyn KvWrite>> {
        let tx = self.db.begin_write().map_err(map)?;
        Ok(Box::new(Writer { tx }))
    }

    fn version(&self) -> Result<u64> {
        let snapshot = Snapshot {
            tx: self.db.begin_read().map_err(map)?,
        };
        Ok(read_seq(&mut |key| snapshot.get(key))?.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_legacy_commit_sequence_moves_only_with_the_next_commit() {
        let dir = std::env::temp_dir().join(format!("redb-seq-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("records.redb");
        {
            let db = Database::create(&path).unwrap();
            let tx = db.begin_write().unwrap();
            tx.open_table(TABLE)
                .unwrap()
                .insert(LEGACY_SEQ_KEY, 41u64.to_be_bytes().as_slice())
                .unwrap();
            tx.commit().unwrap();
        }
        let legacy_at = |kv: &RedbKv| {
            let read = kv.db.begin_read().unwrap();
            let table = read.open_table(TABLE).unwrap();
            (
                table.get(LEGACY_SEQ_KEY).unwrap().is_some(),
                table.get(SEQ_KEY).unwrap().is_some(),
            )
        };
        let kv = RedbKv::open_path(&path).unwrap();
        // Opening reads the legacy key and writes nothing.
        assert_eq!(kv.version().unwrap(), 41);
        assert_eq!(kv.versioned_snapshot().unwrap().1, 41);
        assert_eq!(legacy_at(&kv), (true, false));
        // The next commit counts from it and moves it in the same transaction.
        assert_eq!(kv.begin_write().unwrap().commit().unwrap(), 42);
        assert_eq!(legacy_at(&kv), (false, true));
        assert_eq!(kv.version().unwrap(), 42);
        drop(kv);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
