//! The redb implementation of `Kv`. This is the only file that names redb types.
//!
//! All records live in one redb table, `kv`, keyed by the store's byte keys. The commit sequence is
//! kept under key `M\0seq` and is bumped inside every write transaction, so it commits atomically
//! with the records it counts.

use crate::commit_log::{
    AcceptHook, CommitClock, CommitMeta, CommitPosition, LogOpRef, LogSettings, LogState,
};
use crate::error::{
    READ_ONLY_TRANSACTION, Result, STORE_CLOSED, STORE_CORRUPT, STORE_IO, STORE_LOCKED, StoreError,
};
use crate::kv::{FileBackend, Kv, KvRead, KvWrite};
use redb::{
    Database, DatabaseError, Durability, MultimapTableHandle, ReadOnlyDatabase, ReadTransaction,
    ReadableDatabase, ReadableTable, StorageBackend, TableDefinition, TableHandle,
    WriteTransaction,
};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

const TABLE: TableDefinition<&[u8], &[u8]> = TableDefinition::new("kv");
/// Durable id reservations (multi-user mode, `occ_kv.rs` "Id sequences"): per id sequence key, the id below which every
/// id may already have been handed out, so a reopen after a crash starts at or above it. A table of its own, written in
/// commits outside the commit sequence: no `M\0seq` bump, no commit record, no conflict check, and not in the `kv` table
/// that store snapshots and followers copy. Absent on a brain multi-user mode never allocated on.
const RESERVATIONS: TableDefinition<&[u8], u64> = TableDefinition::new("id_reservations");
/// The commit sequence. It sorts just before the store's id counters (`M` + `next_...`), which
/// every commit that creates a record also writes, so such a commit changes one B-tree leaf for
/// both instead of two. No store key equals it: a store meta key is `M` and a name, and no name
/// starts with byte 0. Puts and scans treat it as reserved, like every key that starts with byte 0.
const SEQ_KEY: &[u8] = b"M\0seq";
/// Where record files written before store format 3 keep the commit sequence. The first commit
/// on such a file (the format upgrade) moves it to `SEQ_KEY` in the same transaction, so a crash
/// never leaves an older build a file whose sequence it cannot find.
const LEGACY_SEQ_KEY: &[u8] = b"\0seq";
/// The newest durable commit time (8-byte big-endian i64; multi-user mode, `commit_log::CommitClock`),
/// written in the same transaction as the commit it times. Reserved like `SEQ_KEY`: no store key
/// equals it and no scan reaches it. Absent on a brain no commit clock ever ran on.
pub const COMMIT_TIME_KEY: &[u8] = b"M\0ctime";

/// The newest durable commit time `read` holds.
pub fn read_commit_time(read: &dyn KvRead) -> Result<Option<i64>> {
    match read.get(COMMIT_TIME_KEY)? {
        None => Ok(None),
        Some(bytes) => Ok(Some(i64::from_be_bytes(
            bytes.as_slice().try_into().map_err(|_| {
                StoreError::new(STORE_CORRUPT, "the commit time record is malformed")
            })?,
        ))),
    }
}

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
    /// The commit log, once enabled (`Kv::enable_commit_log`); `None` keeps every commit as it
    /// was before the log existed. Only a writer, which holds redb's write lock, takes it.
    log: Arc<CommitLog>,
}

/// The single-writer store's commit log state.
#[derive(Default)]
struct CommitLog {
    state: Mutex<Option<LogState>>,
    on: AtomicBool,
    /// A commit failed after its log bookkeeping was planned: the next writer reloads it.
    dirty: AtomicBool,
    /// The commit clock, once installed (`Kv::set_commit_clock`).
    clock: Mutex<Option<Arc<CommitClock>>>,
    /// Serializes a timed or logged commit from its accept step to its bookkeeping.
    finish: Arc<Mutex<()>>,
}

impl RedbKv {
    /// A follower's write (`follower.rs`): runs `f` on a raw writer (no commit log, no commit clock:
    /// the follower copies its primary's records, it does not make its own) and commits it with
    /// commit sequence `sequence` instead of the next one, and the durable commit time raised to
    /// at least `commit_time`. A sequence below the current one is refused. Not for a record file a
    /// store keeps a log or a clock on.
    pub fn replica_write<T>(
        &self,
        sequence: u64,
        commit_time: Option<i64>,
        f: impl FnOnce(&mut dyn KvWrite) -> Result<T>,
    ) -> Result<T> {
        self.replica_commit(sequence, false, commit_time, f)
    }

    /// `replica_write` that may also move the commit sequence back: a follower installing a
    /// snapshot of another history (`follower.rs`), which replaces every key in the same write.
    /// The durable commit time never moves back.
    pub fn replica_reset<T>(
        &self,
        sequence: u64,
        commit_time: Option<i64>,
        f: impl FnOnce(&mut dyn KvWrite) -> Result<T>,
    ) -> Result<T> {
        self.replica_commit(sequence, true, commit_time, f)
    }

    fn replica_commit<T>(
        &self,
        sequence: u64,
        allow_back: bool,
        commit_time: Option<i64>,
        f: impl FnOnce(&mut dyn KvWrite) -> Result<T>,
    ) -> Result<T> {
        if self.log.on.load(Ordering::Acquire)
            || self
                .log
                .clock
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .is_some()
        {
            return Err(StoreError::new(
                crate::error::INVALID_STATE,
                "a replica write runs only on a follower's record file",
            ));
        }
        let tx = self.db.begin_write().map_err(map)?;
        let mut w = Box::new(Writer {
            tx,
            logged: None,
            clock: None,
            commit_time: None,
            finish: self.log.finish.clone(),
            pinned_sequence: Some(sequence),
            allow_back,
        });
        let value = f(&mut *w)?;
        if let Some(time) = commit_time {
            let current = read_commit_time(&*w)?.unwrap_or(i64::MIN);
            w.commit_time = Some(current.max(time));
        }
        w.bump_and_commit()?;
        Ok(value)
    }

    /// The durable id reservation of sequence `key` (`RESERVATIONS`), `None` when there is none.
    pub(crate) fn id_reservation(&self, key: &[u8]) -> Result<Option<u64>> {
        let tx = self.db.begin_read().map_err(map)?;
        let table = match tx.open_table(RESERVATIONS) {
            Ok(table) => table,
            Err(redb::TableError::TableDoesNotExist(_)) => return Ok(None),
            Err(e) => return Err(map(e)),
        };
        Ok(table.get(key).map_err(map)?.map(|v| v.value()))
    }

    /// Sets (`Some`) or removes (`None`) id reservations in one durable commit that is not counted in the commit
    /// sequence. Never called while this thread holds a write transaction of this file.
    pub(crate) fn set_id_reservations(&self, set: &[(Vec<u8>, Option<u64>)]) -> Result<()> {
        let mut tx = self.db.begin_write().map_err(map)?;
        tx.set_durability(Durability::Immediate)
            .map_err(|e| StoreError::io(format!("record store: {e}")))?;
        {
            let mut table = tx.open_table(RESERVATIONS).map_err(map)?;
            for (key, value) in set {
                match value {
                    Some(v) => {
                        table.insert(key.as_slice(), *v).map_err(map)?;
                    }
                    None => {
                        table.remove(key.as_slice()).map_err(map)?;
                    }
                }
            }
        }
        tx.commit().map_err(map)?;
        Ok(())
    }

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

    /// Opens the record file of an open that keeps the format number for writing (`Store::open_dir_in`), only while it is
    /// still what the look read ([`look`]): `None`, with nothing written, when it is not. A [`KeptFile::Missing`] file is
    /// created anew, never opened if one is there now; a held file is opened through a clone of the look's own handle and
    /// checked under redb's lock ([`PinnedFile`]): the path still names it, and it has no byte when the look found none,
    /// or the same first bytes (redb's header) as the look read. The record table is created only in a file the look
    /// found without one; a file the look found with one and that has none now is `store_corrupt`. With `create` false it
    /// creates no file and sets up no empty one, as [`Self::open_existing_path`]: `store_missing` and `store_io`.
    pub(crate) fn open_kept(path: &Path, kept: KeptFile, create: bool) -> Result<Option<Self>> {
        let io = |e: std::io::Error| StoreError::io(format!("opening {}: {e}", path.display()));
        if !create {
            match &kept {
                KeptFile::Missing => {
                    return Err(StoreError::new(
                        crate::error::STORE_MISSING,
                        format!("{} is not there; nothing was created", path.display()),
                    ));
                }
                KeptFile::Held(held) if matches!(held.expect, Expect::Empty) => {
                    return Err(StoreError::io(format!(
                        "record store: {} is empty and this open creates no brain; nothing was written",
                        path.display()
                    )));
                }
                KeptFile::Held(_) => {}
            }
        }
        let held = match kept {
            KeptFile::Missing => match HeldFile::create_new(path).map_err(io)? {
                Some(held) => held,
                None => return Ok(None),
            },
            KeptFile::Held(held) => held,
        };
        if matches!(held.expect, Expect::LookAgain | Expect::Bytes) {
            return Ok(None);
        }
        let Some(db) = open_pinned(&held, held.expect.clone()).map_err(map)? else {
            return Ok(None);
        };
        if held.table && db.begin_read().map_err(map)?.open_table(TABLE).is_err() {
            return Err(StoreError::new(
                STORE_CORRUPT,
                "the record file has no record table, but it had one when this open looked at it; this open keeps the \
                 format number, so it did not create the table and wrote no record",
            ));
        }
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
        Ok(Self {
            db: Arc::new(db),
            log: Arc::new(CommitLog::default()),
        })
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
    /// changes), then opened read-only. The file is opened once by its path and every step opens a clone of that one
    /// file, checked under redb's lock ([`PinnedFile`]); when another file took its place, `store_locked` and nothing
    /// is written. Errors as `open_path`, and `store_locked` while another handle has it open.
    pub fn open_path_recovering(path: &Path) -> Result<Self> {
        let io = |e: std::io::Error| StoreError::io(format!("reading {}: {e}", path.display()));
        let Some(held) = HeldFile::open(path).map_err(io)? else {
            return Self::open_path(path);
        };
        let replaced = || {
            StoreError::new(
                STORE_LOCKED,
                "another record file took the place of the one this open read; nothing was written",
            )
        };
        // The bytes the recovering open compares under its lock: a file a restore copies over this one in place keeps
        // its inode, so only its bytes tell it apart, and it is never opened for writing.
        let before = held.header().map_err(io)?;
        match open_read_only_pinned(&held) {
            Ok(Some(db)) => return Ok(Self { db }),
            Ok(None) => return Err(replaced()),
            Err(DatabaseError::RepairAborted) => {}
            Err(e) => return Err(map(e)),
        }
        #[cfg(test)]
        if let Some(hook) = BEFORE_LOOK_RECOVERY.with(|h| h.borrow_mut().take()) {
            hook();
        }
        match open_pinned(&held, Expect::Header(before)).map_err(map)? {
            Some(db) => drop(db),
            None => return Err(replaced()),
        }
        match open_read_only_pinned(&held).map_err(map)? {
            Some(db) => Ok(Self { db }),
            None => Err(replaced()),
        }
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

    /// Writes the commit sequence `version` (and the source's durable commit time, when it kept
    /// one), syncs every earlier batch with it and closes the file cleanly.
    pub fn finish(self, version: u64, commit_time: Option<i64>) -> Result<()> {
        let mut tx = self.db.begin_write().map_err(map)?;
        tx.set_durability(Durability::Immediate)
            .map_err(|e| StoreError::io(format!("record store: {e}")))?;
        {
            let mut table = tx.open_table(TABLE).map_err(map)?;
            table
                .insert(SEQ_KEY, version.to_be_bytes().as_slice())
                .map_err(map)?;
            if let Some(time) = commit_time {
                table
                    .insert(COMMIT_TIME_KEY, time.to_be_bytes().as_slice())
                    .map_err(map)?;
            }
        }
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

/// `peek` that tells a missing key (`Ok(None)`) from a file that cannot be read without opening it
/// for writing (`Err`: redb must recover it first).
pub fn peek_checked(path: &Path, key: &[u8]) -> Result<Option<Vec<u8>>> {
    let db = Database::builder().open_read_only(path).map_err(map)?;
    let tx = db.begin_read().map_err(map)?;
    let table = match tx.open_table(TABLE) {
        Ok(table) => table,
        Err(redb::TableError::TableDoesNotExist(_)) => return Ok(None),
        Err(e) => return Err(map(e)),
    };
    Ok(table.get(key).map_err(map)?.map(|v| v.value().to_vec()))
}

/// What an open that keeps the format number reads of a record file before it opens the file for writing
/// (`Store::open_dir_in`): one look that changes no record. A file a crash left open gets redb's recovery first (one
/// writable open that runs no transaction: it rewrites pages, never a record), as `RedbReadOnlyKv::open_path_recovering`.
pub(crate) enum RecordsLook {
    /// No record file.
    Missing,
    /// A record file with no byte (a crash before redb wrote its header), held open.
    NoBytes(HeldFile),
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
    db: Option<LookHandle>,
    held: HeldFile,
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

    /// Whether the file holds any entry besides the commit sequence (see [`KvRead::holds_entries`]).
    pub(crate) fn holds_entries(&self) -> Result<bool> {
        match &self.snapshot {
            Some(s) => s.holds_entries(),
            None => Ok(false),
        }
    }

    /// Ends the read and closes the look's database, and gives back the record file the look held: an open that keeps
    /// the format number opens that file for writing, and only while it is still what the look read
    /// ([`RedbKv::open_kept`]). The database is closed first, so no two redb handles of the one file are ever open at
    /// once (they would share its locks).
    pub(crate) fn into_held(mut self) -> HeldFile {
        self.snapshot = None;
        self.db = None;
        self.held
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
/// so there the open does not tell one file from another.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FileId(u64, u64);

impl FileId {
    fn of(meta: &std::fs::Metadata) -> FileId {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            FileId(meta.dev(), meta.ino())
        }
        #[cfg(not(unix))]
        {
            let _ = meta;
            FileId(0, 0)
        }
    }
}

/// How many bytes of the record file's start a look keeps to compare: redb's header (its two commit slots, with the
/// root page and its checksum and the last transaction id) is well inside them.
const HEADER_BYTES: usize = 4096;

/// What a pinned open expects of the held file when it checks it under redb's lock ([`PinnedFile`]).
#[derive(Clone, Debug)]
enum Expect {
    /// At least one byte: the open runs redb's recovery or opens it read-only, never sets up a new database in it.
    Bytes,
    /// No byte: the open sets up a new database in it.
    Empty,
    /// These first bytes, read by the look under its own lock: the records the look read, unchanged since.
    Header(Vec<u8>),
    /// Nothing to compare: the look recovered the file, and closing that handle rewrote its header. The open that keeps
    /// the format number looks again instead.
    LookAgain,
}

/// The record file a look opened, kept open: every later step opens a clone of it, never the path again.
#[derive(Debug)]
pub(crate) struct HeldFile {
    file: std::fs::File,
    path: std::path::PathBuf,
    id: FileId,
    expect: Expect,
    /// Whether the look found the record table: a writable open never creates it in such a file.
    table: bool,
}

/// The record file an open that keeps the format number opens for writing ([`RedbKv::open_kept`]).
#[derive(Debug)]
pub(crate) enum KeptFile {
    /// The look found no record file: the open creates it, and only while none is there.
    Missing,
    /// The record file the look held.
    Held(HeldFile),
}

/// Whether a failed read-and-write open of a record file should fall back to a read-only open: the file is not
/// writable for this user, or it is on a read-only filesystem. A healthy store there still opens to read.
fn read_only_fallback(e: &std::io::Error) -> bool {
    matches!(
        e.kind(),
        std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ReadOnlyFilesystem
    )
}

impl HeldFile {
    /// Opens the file at `path` once, to read and write when it may (redb's writable open needs both), else only to
    /// read. `None` when there is no file.
    fn open(path: &Path) -> std::io::Result<Option<HeldFile>> {
        let opened = match std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)
        {
            Err(e) if read_only_fallback(&e) => std::fs::File::open(path),
            other => other,
        };
        let file = match opened {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        let id = FileId::of(&file.metadata()?);
        Ok(Some(HeldFile {
            file,
            path: path.to_path_buf(),
            id,
            expect: Expect::Bytes,
            table: false,
        }))
    }

    /// Creates the record file at `path`, which must not be there: `None` when a file is there now (another open, or
    /// a restore, put one there since the look found none).
    fn create_new(path: &Path) -> std::io::Result<Option<HeldFile>> {
        let file = match std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(path)
        {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Ok(None),
            Err(e) => return Err(e),
        };
        let id = FileId::of(&file.metadata()?);
        Ok(Some(HeldFile {
            file,
            path: path.to_path_buf(),
            id,
            expect: Expect::Empty,
            table: false,
        }))
    }

    /// The first bytes of the held file, as many as it holds up to [`HEADER_BYTES`].
    fn header(&self) -> std::io::Result<Vec<u8>> {
        let len = usize::try_from(self.file.metadata()?.len())
            .unwrap_or(usize::MAX)
            .min(HEADER_BYTES);
        let mut out = vec![0; len];
        read_exact_at(&self.file, &mut out, 0)?;
        Ok(out)
    }

    /// A redb backend on a clone of the held file that checks it under redb's first lock ([`PinnedFile`]), and the flag
    /// that says the check failed.
    fn pinned(&self, expect: Expect) -> std::io::Result<(PinnedFile, Arc<AtomicBool>)> {
        let replaced = Arc::new(AtomicBool::new(false));
        let file = redb::backends::FileBackend::new(self.file.try_clone()?)
            .map_err(|e| std::io::Error::other(e.to_string()))?;
        Ok((
            PinnedFile {
                file,
                probe: self.file.try_clone()?,
                path: self.path.clone(),
                id: self.id,
                expect,
                checked: AtomicBool::new(false),
                replaced: replaced.clone(),
            },
            replaced,
        ))
    }
}

#[cfg(unix)]
fn read_exact_at(file: &std::fs::File, out: &mut [u8], offset: u64) -> std::io::Result<()> {
    std::os::unix::fs::FileExt::read_exact_at(file, out, offset)
}

#[cfg(not(any(unix, windows)))]
fn read_exact_at(file: &std::fs::File, out: &mut [u8], offset: u64) -> std::io::Result<()> {
    use std::io::{Read, Seek, SeekFrom};
    let mut clone = file.try_clone()?;
    clone.seek(SeekFrom::Start(offset))?;
    clone.read_exact(out)
}

#[cfg(windows)]
fn read_exact_at(file: &std::fs::File, mut out: &mut [u8], mut offset: u64) -> std::io::Result<()> {
    while !out.is_empty() {
        let n = std::os::windows::fs::FileExt::seek_read(file, out, offset)?;
        if n == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        out = &mut out[n..];
        offset += n as u64;
    }
    Ok(())
}

/// redb's backend on a clone of a held record file ([`HeldFile`]). redb takes its file locks before it reads or writes
/// anything (`lock_for_open`); the first lock it gets here also checks, under that lock, that the path still names the
/// held file and that the file is what the open expects ([`Expect`]). When it is not, the backend gives the lock back
/// and answers that the file is locked, so redb's open fails before it touches a byte, and `replaced` says why. Until
/// the check passes, every read, write and length call fails, so nothing reaches the file before it.
#[derive(Debug)]
struct PinnedFile {
    file: redb::backends::FileBackend,
    /// Another clone, to read the held file's metadata and first bytes (it shares the file and its locks).
    probe: std::fs::File,
    path: std::path::PathBuf,
    id: FileId,
    expect: Expect,
    checked: AtomicBool,
    replaced: Arc<AtomicBool>,
}

impl PinnedFile {
    /// Whether the path still names the held file and the file is as expected. Run under redb's first lock.
    fn still_the_file(&self) -> std::io::Result<bool> {
        let held = self.probe.metadata()?;
        if FileId::of(&held) != self.id {
            return Ok(false);
        }
        match std::fs::metadata(&self.path) {
            Ok(named) if FileId::of(&named) == self.id => {}
            Ok(_) => return Ok(false),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e),
        }
        Ok(match &self.expect {
            Expect::Bytes => held.len() > 0,
            Expect::Empty => held.len() == 0,
            Expect::Header(want) => {
                if held.len() < want.len() as u64 || want.is_empty() {
                    false
                } else {
                    let mut now = vec![0; want.len()];
                    read_exact_at(&self.probe, &mut now, 0)?;
                    now == *want
                }
            }
            Expect::LookAgain => false,
        })
    }

    /// After redb's lock call on `start..end` returned `taken`: the first lock taken runs the check.
    fn after_lock(
        &self,
        taken: bool,
        start: std::ops::Bound<u64>,
        end: std::ops::Bound<u64>,
    ) -> std::result::Result<bool, redb::BackendError> {
        if !taken || self.checked.load(Ordering::SeqCst) {
            return Ok(taken);
        }
        match self.still_the_file() {
            Ok(true) => {
                self.checked.store(true, Ordering::SeqCst);
                Ok(true)
            }
            Ok(false) => {
                self.replaced.store(true, Ordering::SeqCst);
                self.file.unlock_range(start, end)?;
                Ok(false)
            }
            Err(e) => {
                let _ = self.file.unlock_range(start, end);
                Err(e.into())
            }
        }
    }

    fn ready(&self) -> std::io::Result<()> {
        if self.checked.load(Ordering::SeqCst) {
            Ok(())
        } else {
            Err(std::io::Error::other(
                "the record file was not checked under its lock; nothing was read or written",
            ))
        }
    }
}

impl StorageBackend for PinnedFile {
    fn len(&self) -> std::io::Result<u64> {
        self.ready()?;
        let len = self.file.len()?;
        // A file the open expects bytes in that is empty now was emptied after the check: redb would set it up anew.
        if len == 0 && matches!(self.expect, Expect::Bytes | Expect::Header(_)) {
            self.replaced.store(true, Ordering::SeqCst);
            return Err(std::io::Error::other(
                "the record file was emptied after this open checked it",
            ));
        }
        Ok(len)
    }
    fn read(&self, offset: u64, out: &mut [u8]) -> std::io::Result<()> {
        self.ready()?;
        self.file.read(offset, out)
    }
    fn set_len(&self, len: u64) -> std::io::Result<()> {
        self.ready()?;
        self.file.set_len(len)
    }
    fn sync_data(&self) -> std::io::Result<()> {
        self.ready()?;
        self.file.sync_data()
    }
    fn write(&self, offset: u64, data: &[u8]) -> std::io::Result<()> {
        self.ready()?;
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
        let taken = self.file.try_lock_range(start, end)?;
        self.after_lock(taken, start, end)
    }
    fn try_lock_shared_range(
        &self,
        start: std::ops::Bound<u64>,
        end: std::ops::Bound<u64>,
    ) -> std::result::Result<bool, redb::BackendError> {
        let taken = self.file.try_lock_shared_range(start, end)?;
        self.after_lock(taken, start, end)
    }
    fn lock_range(
        &self,
        start: std::ops::Bound<u64>,
        end: std::ops::Bound<u64>,
    ) -> std::result::Result<(), redb::BackendError> {
        self.file.lock_range(start, end)?;
        if self.after_lock(true, start, end)? {
            Ok(())
        } else {
            Err(std::io::Error::other(
                "another record file took the place of the one the open read",
            )
            .into())
        }
    }
    fn lock_shared_range(
        &self,
        start: std::ops::Bound<u64>,
        end: std::ops::Bound<u64>,
    ) -> std::result::Result<(), redb::BackendError> {
        self.file.lock_shared_range(start, end)?;
        if self.after_lock(true, start, end)? {
            Ok(())
        } else {
            Err(std::io::Error::other(
                "another record file took the place of the one the open read",
            )
            .into())
        }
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

/// redb's writable open of a clone of `held`, checked under its lock as `expect` says ([`PinnedFile`]): `None`, with
/// nothing written, when the check fails. With [`Expect::Empty`] redb sets up a new database in the file; with any
/// other expectation the file holds bytes when redb reads it, so it never does.
fn open_pinned(
    held: &HeldFile,
    expect: Expect,
) -> std::result::Result<Option<Database>, DatabaseError> {
    #[cfg(test)]
    if let Some(hook) = AFTER_SAME_FILE_CHECK.with(|h| h.borrow_mut().take()) {
        hook();
    }
    let (backend, replaced) = held.pinned(expect)?;
    match Database::builder().create_with_backend(backend) {
        Ok(db) => Ok(Some(db)),
        Err(_) if replaced.load(Ordering::SeqCst) => Ok(None),
        Err(e) => Err(e),
    }
}

/// redb's read-only open of a clone of `held`, checked under its lock ([`PinnedFile`], [`Expect::Bytes`]): `None` when
/// another file took its place.
fn open_read_only_pinned(
    held: &HeldFile,
) -> std::result::Result<Option<ReadOnlyDatabase>, DatabaseError> {
    let (backend, replaced) = held.pinned(Expect::Bytes)?;
    match Database::builder().open_read_only_with_backend(backend) {
        Ok(db) => Ok(Some(db)),
        Err(_) if replaced.load(Ordering::SeqCst) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Opens a file that a writer left without closing it (redb's `RepairAborted` on a read-only open): one writable open of
/// a clone of the held file runs redb's recovery, and the look reads through that same handle (no transaction writes),
/// so a writer that opens the file after the recovery cannot leave it for recovery again before the read. `None` when,
/// under redb's lock, the path no longer names the held file or its first bytes are not `before`, read before the
/// read-only open that met `RepairAborted` ([`PinnedFile`], [`Expect::Header`]): the open then reads `FORMAT` and looks
/// again from the start, so a file a restore puts in place, by rename or by a copy over this one, is never opened for
/// writing before its `FORMAT` is read.
fn look_recovered(
    held: &HeldFile,
    before: Vec<u8>,
) -> std::result::Result<Option<LookHandle>, RecordsLook> {
    #[cfg(test)]
    if let Some(hook) = BEFORE_LOOK_RECOVERY.with(|h| h.borrow_mut().take()) {
        hook();
    }
    let db = match open_pinned(held, Expect::Header(before)) {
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
    /// Runs once after a read-only open met redb's `RepairAborted` and before the open that runs redb's recovery (in
    /// [`look`] and in [`RedbReadOnlyKv::open_path_recovering`]): the seam a test uses to stand for a restore that puts
    /// another file in place in between.
    pub(crate) static BEFORE_LOOK_RECOVERY: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
    /// Runs once before redb opens a held record file for writing (the look's recovery, or the kept writable open),
    /// after the clone is made and before redb takes its lock: the seam a test uses to stand for a restore that empties
    /// the file in place, or renames another file into its place, in between.
    pub(crate) static AFTER_SAME_FILE_CHECK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
    /// Runs once in [`look`] after the open that runs redb's recovery and before the look reads the file: the seam a test
    /// uses to stand for a writer that opens the recovered file and crashes again.
    pub(crate) static AFTER_LOOK_RECOVERY: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

/// Reads the record file at `path` in one read transaction (see [`RecordsLook`]). `store_io` when the file cannot be
/// read at all (its metadata, or opening it). The look opens the file once and keeps it ([`HeldFile`]); every later open
/// is of a clone of that one file, checked under redb's lock ([`PinnedFile`]): `None`, with nothing written, when another
/// file takes that file's place during the look (or a restore empties it before the recovery). The caller then reads
/// `FORMAT` again before it looks at the new file (`Store::open_dir_in`).
pub(crate) fn look(path: &Path) -> Result<Option<RecordsLook>> {
    let io = |e: std::io::Error| StoreError::io(format!("reading {}: {e}", path.display()));
    let meta = match std::fs::metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Some(RecordsLook::Missing));
        }
        Err(e) => return Err(io(e)),
    };
    if !meta.is_file() {
        return Ok(Some(RecordsLook::Unreadable("it is not a file".into())));
    }
    let Some(mut held) = HeldFile::open(path).map_err(io)? else {
        return Ok(Some(RecordsLook::Missing));
    };
    if held.file.metadata().map_err(io)?.len() == 0 {
        held.expect = Expect::Empty;
        return Ok(Some(RecordsLook::NoBytes(held)));
    }
    let before = held.header().map_err(io)?;
    let opened = match open_read_only_pinned(&held) {
        Ok(db) => Ok(db.map(LookHandle::ReadOnly)),
        Err(DatabaseError::RepairAborted) => look_recovered(&held, before),
        Err(_) => {
            #[cfg(test)]
            if let Some(hook) = BEFORE_LOOK_RETRY.with(|h| h.borrow_mut().take()) {
                hook();
            }
            // Once more: the writer whose lock failed the first open may have stopped since, also without closing the
            // file (a crash), which leaves it for redb's recovery as above, not damaged.
            let before = match held.header() {
                Ok(before) => before,
                Err(e) => return Err(io(e)),
            };
            match open_read_only_pinned(&held) {
                Ok(db) => Ok(db.map(LookHandle::ReadOnly)),
                Err(DatabaseError::RepairAborted) => look_recovered(&held, before),
                Err(e) => Err(look_error(e)),
            }
        }
    };
    let db = match opened {
        Ok(Some(db)) => db,
        Ok(None) => return Ok(None),
        Err(look) => return Ok(Some(look)),
    };
    // The bytes the writable open compares under its own lock. Read while this handle holds the file: a read-only
    // handle keeps every writer out, so they are the bytes of the records read below. A recovered file's header changes
    // when the recovering handle closes, so the open that keeps the format number looks again ([`Expect::LookAgain`]).
    held.expect = match &db {
        LookHandle::ReadOnly(_) => Expect::Header(held.header().map_err(io)?),
        LookHandle::Recovered(_) => Expect::LookAgain,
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
    held.table = has_table;
    Ok(Some(RecordsLook::Read(Box::new(RecordsSnapshot {
        snapshot: has_table.then_some(Snapshot { tx }),
        other_tables,
        db: Some(db),
        held,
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
            if k.value() != SEQ_KEY && k.value() != COMMIT_TIME_KEY && !f(k.value(), v.value()) {
                break;
            }
        }
    } else {
        for item in range {
            let (k, v) = item.map_err(map)?;
            if k.value() != SEQ_KEY && k.value() != COMMIT_TIME_KEY && !f(k.value(), v.value()) {
                break;
            }
        }
    }
    Ok(())
}

/// Refuses a key the adapter keeps for itself (`OccKv` applies the same rule to its writes).
pub(crate) fn reject_reserved(key: &[u8]) -> Result<()> {
    if key.first() == Some(&0) || key == SEQ_KEY || key == COMMIT_TIME_KEY {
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
    /// Set when the store keeps a commit log: the final value (`None`: deleted) of each key this
    /// write changed, and what it says about itself.
    logged: Option<Logged>,
    /// The commit clock, when one is installed: this commit's time, reported before it is durable.
    clock: Option<Arc<CommitClock>>,
    /// The commit time set by the optimistic pipeline over this store (`KvWrite::set_commit_time`).
    commit_time: Option<i64>,
    /// Held from a timed or logged commit's accept step to its bookkeeping (`CommitLog::finish`).
    finish: Arc<Mutex<()>>,
    /// A replica write (`RedbKv::replica_write`): the commit takes this sequence instead of the
    /// next one.
    pinned_sequence: Option<u64>,
    /// With `pinned_sequence`: the sequence may also move back (`RedbKv::replica_reset`).
    allow_back: bool,
}

struct Logged {
    log: Arc<CommitLog>,
    ops: BTreeMap<Vec<u8>, LoggedOp>,
    meta: CommitMeta,
}

/// What a logged single-writer commit did to one key: its final value, its delete, or (when the
/// write did nothing else to the key) an id sequence raised to at least a value.
enum LoggedOp {
    Put(Vec<u8>),
    Delete,
    Raise(u64),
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
        if let Some(logged) = &mut self.logged {
            logged
                .ops
                .insert(key.to_vec(), LoggedOp::Put(value.to_vec()));
        }
        Ok(())
    }

    fn raise_counter(&mut self, key: &[u8], value: u64) -> Result<()> {
        // As the default, plus: with the log on, a raise on a key this write did not otherwise
        // touch is logged as the raise itself (replayed as a max), not as the value it read.
        let current = match self.get(key)? {
            Some(bytes) => crate::keys::be8(&bytes)
                .ok_or_else(|| StoreError::new(STORE_CORRUPT, "bad id counter"))?,
            None => 0,
        };
        let raised_alone = self
            .logged
            .as_ref()
            .map(|l| matches!(l.ops.get(key), None | Some(LoggedOp::Raise(_))));
        if current < value {
            self.put(key, &value.to_be_bytes())?;
        }
        if raised_alone == Some(true)
            && let Some(logged) = &mut self.logged
        {
            let prior = match logged.ops.get(key) {
                Some(LoggedOp::Raise(m)) => *m,
                _ => 0,
            };
            logged
                .ops
                .insert(key.to_vec(), LoggedOp::Raise(prior.max(value)));
        }
        Ok(())
    }

    fn delete(&mut self, key: &[u8]) -> Result<()> {
        reject_reserved(key)?;
        let mut table = self.tx.open_table(TABLE).map_err(map)?;
        table.remove(key).map_err(map)?;
        if let Some(logged) = &mut self.logged {
            logged.ops.insert(key.to_vec(), LoggedOp::Delete);
        }
        Ok(())
    }

    fn set_commit_meta(&mut self, meta: CommitMeta) {
        if let Some(logged) = &mut self.logged {
            logged.meta = meta;
        }
    }

    fn set_commit_time(&mut self, time: i64) {
        self.commit_time = Some(time);
    }

    fn commit(self: Box<Self>) -> Result<u64> {
        self.commit_position().map(|p| p.sequence)
    }

    fn commit_position(mut self: Box<Self>) -> Result<CommitPosition> {
        let clock = self.clock.take();
        let logged = self.logged.take();
        if clock.is_none() && logged.is_none() {
            // Multi-user mode off: the commit as it always was.
            return self
                .bump_and_commit()
                .map(|next| CommitPosition::new(next, 0));
        }
        // The commit's time, its record, the file commit and the bookkeeping after it happen under
        // one lock: redb releases its write lock when the file commit returns, so without this the
        // next writer could time or log its commit against state this one has not published yet.
        let finish = self.finish.clone();
        let _finish = finish.lock().unwrap_or_else(|p| p.into_inner());
        let (current, _) = read_seq(&mut |key| self.get(key))?;
        let position = CommitPosition::new(current + 1, 0);
        if let Some(clock) = &clock {
            // The accept step: this writer holds redb's write lock, so no later commit is accepted first.
            let time = clock.time_for(None);
            // A commit written under the primary lease (`primary.rs`) is accepted only inside it;
            // refused, it is dropped here and nothing of it is written or reported.
            if let Some(fence) = logged.as_ref().and_then(|l| l.meta.fence.as_ref()) {
                fence.admit(time)?;
            }
            clock.report(position, time);
            self.commit_time = Some(time);
        } else if logged.as_ref().is_some_and(|l| l.meta.fence.is_some()) {
            return Err(StoreError::new(
                STORE_CORRUPT,
                "a fenced commit needs the commit clock",
            ));
        }
        // With the log on: the record of this commit, its trims and the meta record go into the
        // same redb transaction as the records (`commit_log.rs`).
        let mut log = None;
        if let Some(Logged {
            log: shared,
            ops,
            meta,
        }) = logged
        {
            let Some(commit_time) = self.commit_time else {
                return Err(StoreError::new(
                    STORE_CORRUPT,
                    "the commit log is on but the commit has no commit time",
                ));
            };
            let mut guard = shared.state.lock().unwrap_or_else(|p| p.into_inner());
            let Some(state) = guard.as_mut() else {
                return Err(StoreError::new(
                    STORE_CORRUPT,
                    "the commit log was enabled but holds no state",
                ));
            };
            if shared.dirty.load(Ordering::Acquire) {
                *state = LogState::load(&*self, state.settings.clone())?;
                shared.dirty.store(false, Ordering::Release);
            }
            let origin = state.origin_for(&meta);
            let value = crate::commit_log::encode_record(
                &origin,
                commit_time,
                &meta.write_ids,
                ops.iter().map(|(k, v)| {
                    (
                        k.as_slice(),
                        match v {
                            LoggedOp::Put(v) => LogOpRef::Put(v),
                            LoggedOp::Delete => LogOpRef::Delete,
                            LoggedOp::Raise(m) => LogOpRef::RaiseCounter(*m),
                        },
                    )
                }),
            );
            let append = state.write(&mut *self, &[(position, value)])?;
            drop(guard);
            log = Some((shared, append));
        }
        let time = self.commit_time;
        match self.bump_and_commit() {
            Ok(next) => {
                if let (Some(clock), Some(time)) = (&clock, time) {
                    clock.committed(time);
                }
                if let Some((shared, append)) = log {
                    let mut guard = shared.state.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(state) = guard.as_mut() {
                        state.applied(append);
                    }
                }
                Ok(CommitPosition::new(next, 0))
            }
            Err(e) => {
                // A failed commit leaves no time behind (the clock keeps its last durable time) and
                // its log bookkeeping is reloaded before the next commit.
                if let Some((shared, _)) = log {
                    shared.dirty.store(true, Ordering::Release);
                }
                Err(e)
            }
        }
    }
}

impl Writer {
    /// Bumps the commit sequence in this transaction and commits it durably.
    fn bump_and_commit(mut self: Box<Self>) -> Result<u64> {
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
            let next = match self.pinned_sequence {
                Some(pinned) if pinned < current && !self.allow_back => {
                    return Err(StoreError::new(
                        STORE_CORRUPT,
                        format!(
                            "a replica write would move the commit sequence back from {current} to {pinned}"
                        ),
                    ));
                }
                Some(pinned) => pinned,
                None => current + 1,
            };
            table
                .insert(SEQ_KEY, next.to_be_bytes().as_slice())
                .map_err(map)?;
            if let Some(time) = self.commit_time {
                table
                    .insert(COMMIT_TIME_KEY, time.to_be_bytes().as_slice())
                    .map_err(map)?;
            }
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
        let logged = self.log.on.load(Ordering::Acquire).then(|| Logged {
            log: self.log.clone(),
            ops: BTreeMap::new(),
            meta: CommitMeta::default(),
        });
        let clock = self
            .log
            .clock
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        Ok(Box::new(Writer {
            tx,
            logged,
            clock,
            commit_time: None,
            finish: self.log.finish.clone(),
            pinned_sequence: None,
            allow_back: false,
        }))
    }

    fn version(&self) -> Result<u64> {
        let snapshot = Snapshot {
            tx: self.db.begin_read().map_err(map)?,
        };
        Ok(read_seq(&mut |key| snapshot.get(key))?.0)
    }

    fn enable_commit_log(&self, settings: LogSettings) -> Result<()> {
        if self
            .log
            .clock
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_none()
        {
            return Err(StoreError::new(
                crate::error::INVALID_STATE,
                "the commit log needs the commit clock (`Kv::set_commit_clock`) first",
            ));
        }
        let state = LogState::load(&*self.snapshot()?, settings)?;
        *self.log.state.lock().unwrap_or_else(|p| p.into_inner()) = Some(state);
        self.log.dirty.store(false, Ordering::Release);
        self.log.on.store(true, Ordering::Release);
        Ok(())
    }

    fn commit_log_enabled(&self) -> bool {
        self.log.on.load(Ordering::Acquire)
    }

    fn clear_commit_clock(&self) {
        *self.log.clock.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    fn set_commit_clock(
        &self,
        clock: Arc<dyn crate::env::Env>,
        hook: Option<AcceptHook>,
    ) -> Result<()> {
        let mut slot = self.log.clock.lock().unwrap_or_else(|p| p.into_inner());
        if slot.is_none() {
            let last = crate::commit_log::floor_time(&*self.snapshot()?)?;
            *slot = Some(Arc::new(CommitClock::new(clock, last)));
        }
        if let Some(c) = slot.as_ref() {
            c.set_hook(hook);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_record_file_that_is_not_writable_still_opens_to_read() {
        // A read-only filesystem gives `ReadOnlyFilesystem`, a file without write permission gives `PermissionDenied`;
        // both fall back to a read-only open, so the seed-id check still reads a healthy store there.
        for kind in [
            std::io::ErrorKind::PermissionDenied,
            std::io::ErrorKind::ReadOnlyFilesystem,
        ] {
            assert!(read_only_fallback(&std::io::Error::from(kind)), "{kind:?}");
        }
        for kind in [std::io::ErrorKind::NotFound, std::io::ErrorKind::Other] {
            assert!(!read_only_fallback(&std::io::Error::from(kind)), "{kind:?}");
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir = std::env::temp_dir().join(format!("redb-ro-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join("records.redb");
            drop(Database::create(&path).unwrap());
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o444)).unwrap();
            // Root opens a 0444 file to write anyway; the open must succeed either way.
            let held = HeldFile::open(&path).unwrap();
            assert!(
                held.is_some(),
                "a read-only record file must still open to read"
            );
            drop(held);
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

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
