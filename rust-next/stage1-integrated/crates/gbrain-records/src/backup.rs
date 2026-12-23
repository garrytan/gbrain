//! Backups and restores. A backup is a copy of the brain's rows in one file, for what is nowhere else. It keeps the text of what is purged later, so a
//! restore gets the list of purges as well.

use crate::disk::Io;
use crate::log;
use crate::rows::{Page, Purge};
use crate::store::{
    ACCESS, COUNTERS, IDENTITY, LOOKUP, PURGES, ROWS, Result, Store, lock, make, only_one, random,
    refuse, rows_in,
};
use redb::{
    AccessGuard, Durability, Key, ReadOnlyDatabase, ReadTransaction, ReadableDatabase,
    ReadableTable, TableDefinition, Value, WriteTransaction,
};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

fn with_end(p: &Path, end: &str) -> PathBuf {
    let mut s = p.as_os_str().to_owned();
    s.push(end);
    s.into()
}
fn folder_of(p: &Path) -> &Path {
    p.parent()
        .filter(|d| !d.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}

struct Brain {
    tx: ReadTransaction,
    salt: [u8; 32],
}
/// Opens a backup without changing it.
fn open_backup(at: &Path) -> Result<Brain> {
    if !at.exists() {
        return refuse(format!("no_backup: there is none at {}", at.display()));
    }
    let tx = ReadOnlyDatabase::open(at)?.begin_read()?;
    let identity = tx.open_table(IDENTITY)?;
    let bytes = |name| -> Result<Vec<u8>> {
        Ok(identity
            .get(name)?
            .map(|v| v.value().to_vec())
            .unwrap_or_default())
    };
    let Ok(salt) = bytes("salt")?.try_into() else {
        return refuse(format!("not_a_backup: {}", at.display()));
    };
    drop(identity);
    Ok(Brain { tx, salt })
}
fn copy_table<K: Key + 'static, V: Value + 'static>(
    from: &ReadTransaction,
    to: &WriteTransaction,
    table: TableDefinition<K, V>,
) -> Result<()> {
    let mut new = to.open_table(table)?;
    for item in from.open_table(table)?.iter()? {
        let (k, v) = item?;
        new.insert(k.value(), v.value())?;
    }
    Ok(())
}
/// Rows are copied, so nothing that lies in free space comes along.
fn copy(
    from: &ReadTransaction,
    to: &Path,
    io: &Arc<Io>,
    salt: &[u8; 32],
    instance: u128,
) -> Result<()> {
    let tx = make(to, io, salt, instance)?.begin_write()?;
    copy_table(from, &tx, ROWS)?;
    copy_table(from, &tx, LOOKUP)?;
    copy_table(from, &tx, ACCESS)?;
    copy_table(from, &tx, COUNTERS)?;
    copy_table(from, &tx, PURGES)?;
    {
        // The new file has nothing of what was purged before.
        let mut counters = tx.open_table(COUNTERS)?;
        let purges = counters.get("purges")?.map_or(0, |v| v.value());
        counters.insert("purges finished", purges)?;
        counters.insert("log", 0)?;
    }
    tx.commit()?;
    Ok(())
}

impl Store {
    /// Everything purged in this brain, in its order. Kept in a place of its own, it keeps those pages and facts out of a brain that is made from an
    /// older backup.
    pub fn purges(&self) -> Result<Vec<Purge>> {
        let v = self.snapshot()?;
        let all = v.tx().open_table(PURGES)?;
        let one = |i: std::result::Result<(_, AccessGuard<(&str, u64)>), _>| {
            let row = i?.1;
            let (uid, at) = row.value();
            Ok(Purge {
                uid: uid.into(),
                at,
            })
        };
        all.iter()?.map(one).collect()
    }
    /// How long each file of its log is at least. 0 if it hasn't had one.
    pub(crate) fn log_bytes(&self) -> Result<u64> {
        let counters = self.snapshot()?.tx().open_table(COUNTERS)?;
        Ok(counters.get("log")?.map_or(0, |v| v.value()))
    }
    pub(crate) fn unfinished_purges(&self) -> Result<Option<u64>> {
        let v = self.snapshot()?;
        let counters = v.tx().open_table(COUNTERS)?;
        let n = |name| Ok::<_, crate::store::Error>(counters.get(name)?.map_or(0, |v| v.value()));
        let purges = n("purges")?;
        Ok((n("purges finished")? < purges).then_some(purges))
    }
    pub fn purges_finished(&self) -> Result<bool> {
        Ok(self.unfinished_purges()?.is_none())
    }
    pub(crate) fn has_unfinished_purges(&self) -> bool {
        self.unfinished_purges().is_ok_and(|p| p.is_some())
    }
    pub(crate) fn finished_purges(&self, n: u64) -> Result<()> {
        self.write(Durability::Immediate, |w| w.count("purges finished", n))
    }

    /// Copies the brain into one file. The good backup that was there stays until the new one is whole.
    pub fn backup(&self, to: &Path) -> Result<()> {
        let folder = folder_of(to).canonicalize()?;
        let Some(name) = to.file_name() else {
            return refuse("backup_needs_a_file_name");
        };
        let to = folder.join(name);
        if to.with_file_name("records.redb").exists() {
            return refuse("backup_into_a_brain: choose a folder that holds no brain");
        }
        // One at a time writes there. The file for that stays.
        let _one = lock(
            &with_end(&to, ".lock"),
            "backup_busy: another backup is being written there",
        )?;
        let new = with_end(&to, ".new");
        copy(
            self.snapshot()?.tx(),
            &new,
            &self.io,
            self.names.salt(),
            self.id(),
        )?;
        self.io.put_in_place(&new, &to)?;
        Ok(())
    }
}

#[derive(Debug, PartialEq)]
pub struct Restored {
    /// Those on the list that the backup still had.
    pub purged_again: usize,
    /// Pages that were made from those, and so are deleted.
    pub deleted: Vec<u64>,
    /// The list has every purge that the backup knows of. Otherwise it's an older one, or another brain's, and pages purged since may be back.
    pub list_was_whole: bool,
}

/// Makes a brain at `to` from a backup, without anything on `purges`: the newest `Store::purges` there is. Until it is whole there is no brain there at all.
pub fn restore(backup: &Path, to: &Path, purges: &[Purge], io: &Arc<Io>) -> Result<Restored> {
    let only = only_one(to)?;
    let at = rows_in(to);
    if at.exists() || log::FILES.iter().any(|f| to.join(f).exists()) {
        return refuse("a_brain_is_there: restore into an empty folder");
    }
    let from = open_backup(backup)?;
    let new = to.join("restoring.redb");
    let instance = u128::from_be_bytes(random()?);
    copy(&from.tx, &new, io, &from.salt, instance)?;
    drop(from);
    let store = Store::open_file(&new, 64 << 20, io.clone(), only)?;
    let had: HashSet<Purge> = store.purges()?.into_iter().collect();
    let there = store.by_uid()?;
    let (purged_again, deleted) = store.write(Durability::Immediate, |w| {
        let (lsn, mut again, mut deleted) = (w.applied()?, 0, BTreeSet::new());
        // In their order, because which facts one takes depends on the pages there were.
        for p in purges.iter().filter(|p| !had.contains(p)) {
            if let Some(id) = there.get(&p.uid) {
                deleted.extend(w.purge_page(*id, lsn, p.at)?);
                deleted.remove(id);
                again += 1;
            } else {
                again += usize::from(w.purge_listed_facts(&p.uid, lsn)?);
                w.list_purge(&p.uid, p.at)?;
            }
        }
        // The wiping below comes before there is a brain.
        let n = w.counter("purges")?;
        w.count("purges finished", n)?;
        Ok((again, deleted.into_iter().collect()))
    })?;
    if purged_again > 0 {
        store.scrub(Duration::ZERO, || Ok(()), |_| ())?;
    }
    io.put_in_place(&new, &at)?;
    let listed: HashSet<&Purge> = purges.iter().collect();
    Ok(Restored {
        purged_again,
        deleted,
        list_was_whole: had.iter().all(|p| listed.contains(p)),
    })
}

impl Store {
    fn by_uid(&self) -> Result<HashMap<String, u64>> {
        let (v, mut out) = (self.snapshot()?, HashMap::new());
        v.unchecked().scan((0, 0), None, |id, _, p: Page| {
            out.insert(p.uid, id);
            Ok(true)
        })?;
        Ok(out)
    }
}
