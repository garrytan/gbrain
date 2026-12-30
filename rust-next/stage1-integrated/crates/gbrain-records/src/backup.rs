//! A backup of a store and what is beside it, made while the brain is in use, and the store made again from one.
//!
//! It holds the store row by row, as it was between two saves, with the saves that Git didn't have then. So whatever only this machine has is in it,
//! also in a brain that was copied from another database, and the numbers of its pages stay.

use crate::backups::{Backups, Cut, Kept, Run, brain_of, rows};
use crate::beside::{self, AllWaiting, Beside, RESTORED_AS, Waiting};
use crate::disk::{Io, open_private};
use crate::engine::{Inner, Options};
use crate::log::Log;
use crate::store::{
    self, ACCESS, COUNTERS, Error, IDENTITY, LOOKUP, ROWS, Result, Snapshot, Store, hex, make, open_rows, random, refuse, rows_in,
};
use std::path::Path;
use std::sync::Arc;

/// How long most pieces of a table are. The keys of the second are hashes, so a day's saves change it all over.
const ROW_PIECE: usize = 64 << 10;
const LOOKUP_PIECE: usize = 8 << 10;
/// How much is written before the new store takes it to the disk.
const AT_ONCE: u64 = 1 << 30;

/// What `Moment::write` and `put_back` call theirs. Whatever else is in a backup is the host's.
pub const PARTS: [&str; 6] = ["identity", "counters", "rows", "lookup", "access", "waiting"];

/// A moment of a brain. Saves go on meanwhile.
pub struct Moment<'a> {
    now: Snapshot<'a>,
    waiting: AllWaiting,
    pub line: String,
}

impl Inner {
    pub fn moment(&self, dir: &Path) -> Result<Moment<'_>> {
        let line = beside::restored_as(dir)?;
        // No save may be between the store and those that wait.
        let (now, waiting) = self.now_and_waiting();
        if self.stopped() {
            return Err(Error::Storage("stopped after a disk error".into()));
        }
        Ok(Moment { now: now?, waiting, line })
    }
}
impl Moment<'_> {
    pub fn applied(&self) -> u64 {
        self.now.applied
    }
    /// The moment itself, for what the host has to know of it.
    pub fn now(&self) -> &Snapshot<'_> {
        &self.now
    }
    pub fn write(&self, run: &mut Run) -> Result<()> {
        let tx = &self.now.tx;
        macro_rules! table {
            ($name:literal, $table:ident, $usual:expr, $key:expr, $value:expr) => {{
                let mut cut = Cut::new(run.part($name), $usual);
                for row in redb::ReadableTable::iter(&tx.open_table($table)?)? {
                    let (k, v) = row?;
                    cut.row(run, $key(&k.value()).as_ref(), $value(&v.value()).as_ref())?;
                }
                cut.end(run)?;
            }};
        }
        fn same<'a>(b: &&'a [u8]) -> &'a [u8] {
            b
        }
        fn text<'a>(b: &&'a str) -> &'a [u8] {
            b.as_bytes()
        }
        table!("identity", IDENTITY, ROW_PIECE, text, same);
        table!("counters", COUNTERS, ROW_PIECE, text, |n: &u64| n.to_be_bytes());
        table!("rows", ROWS, ROW_PIECE, same, same);
        table!("lookup", LOOKUP, LOOKUP_PIECE, same, |n: &u64| n.to_be_bytes());
        table!("access", ACCESS, LOOKUP_PIECE, |n: &u64| n.to_be_bytes(), same);
        let mut cut = Cut::new(run.part("waiting"), ROW_PIECE);
        for (n, w) in self.waiting.iter() {
            cut.row(run, &n.to_be_bytes(), &serde_json::to_vec(w)?)?;
        }
        cut.end(run)
    }
}

/// Makes the store again in a folder that has none, and what goes with it but for the files that the host keeps there. `line`: `None` for a brain that
/// goes on by itself from now on, and otherwise the one it had.
pub fn put_back(from: &Backups, kept: &Kept, dir: &Path, line: Option<&str>, o: &Options) -> Result<()> {
    if rows_in(dir).exists() || dir.join(beside::NAME).exists() {
        return refuse("a_brain_is_there: restore into an empty folder");
    }
    let brain = brain_of(kept)?;
    let mut pieces = from.open(kept);
    let (mut salt, mut format) = (None, 0);
    pieces.each("identity", |piece| {
        rows(piece, |k, v| {
            if k == b"salt" {
                salt = v.try_into().ok();
            }
            Ok(())
        })
    })?;
    pieces.each("counters", |piece| {
        rows(piece, |k, v| {
            if k == b"format" {
                format = number(v)?;
            }
            Ok(())
        })
    })?;
    if format > store::FORMAT {
        return refuse(format!("backup_newer: the backup {} is of a brain of a newer version of GBrain. Nothing was changed. Use that version or a later one", kept.name));
    }
    let Some(salt) = salt else {
        return refuse(format!("backup_damaged: the backup {} doesn't say whose it is", kept.name));
    };
    let new = dir.join("records.new");
    drop(make(&new, &o.io, &salt, brain)?);
    let db = open_rows(&new, o.cache_bytes, &o.io)?;
    let mut tx = Some(db.begin_write()?);
    let mut since = 0;
    macro_rules! table {
        ($name:literal, $table:ident, $key:expr, $value:expr) => {
            pieces.each($name, |piece| {
                {
                    let mut table = tx.as_ref().expect("one is open").open_table($table)?;
                    rows(piece, |k, v| {
                        table.insert($key(k)?, $value(v)?)?;
                        Ok(())
                    })?;
                }
                since += piece.len() as u64;
                if since >= AT_ONCE {
                    tx.take().expect("one is open").commit()?;
                    tx = Some(db.begin_write()?);
                    since = 0;
                }
                Ok(())
            })?;
        };
    }
    fn same(b: &[u8]) -> Result<&[u8]> {
        Ok(b)
    }
    fn text(b: &[u8]) -> Result<&str> {
        std::str::from_utf8(b).map_err(|_| Error::Storage("a name in a backup is no text".into()))
    }
    table!("identity", IDENTITY, text, same);
    table!("counters", COUNTERS, text, number);
    table!("rows", ROWS, same, same);
    table!("lookup", LOOKUP, same, number);
    table!("access", ACCESS, number, same);
    // Its log begins anew.
    let tx = tx.expect("one is open");
    tx.open_table(COUNTERS)?.insert("log", 0)?;
    tx.commit()?;
    drop(db);
    o.io.put_in_place(&new, &rows_in(dir))?;

    let line = match line {
        Some(line) => line.to_owned(),
        None => hex(&random::<16>()?),
    };
    if !line.is_empty() {
        let file = open_private(&dir.join(RESTORED_AS))?;
        o.io.write(&file, 0, line.as_bytes())?;
        o.io.sync_all(&file)?;
    }
    let mut waiting = AllWaiting::new();
    pieces.each("waiting", |piece| {
        rows(piece, |k, v| {
            waiting.insert(number(k)?, serde_json::from_slice::<Waiting>(v)?);
            Ok(())
        })
    })?;
    write_beside(dir, waiting, o)
}
fn number(b: &[u8]) -> Result<u64> {
    let b = b.try_into().map_err(|_| Error::Storage("a number in a backup has another length".into()))?;
    Ok(u64::from_be_bytes(b))
}
/// A brain that follows Git has these beside its store, and all the rest of that file comes from there.
fn write_beside(dir: &Path, waiting: AllWaiting, o: &Options) -> Result<()> {
    let io: Arc<Io> = o.io.clone();
    let store = Store::open_with(dir, o.cache_bytes, io.clone())?;
    let applied = store.snapshot()?.applied;
    drop(Log::open(dir, store.id(), applied, o.log_bytes, io.clone())?);
    if o.pages.is_some() {
        Beside::of(&store, || waiting)?.write(&dir.join(beside::NAME), &io)?;
    }
    Ok(())
}
