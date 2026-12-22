//! Copies of the keys, backups of the rows, and what puts either back.
//!
//! The rows can be copied as often as anyone likes and kept for years: a purge makes them unreadable by erasing a key. The keys can't. A copy
//! of them that a purge doesn't reach still opens what was purged, so the brain knows each copy by its path, updates it in place, and keeps no
//! older one. A purge is finished once every known copy has followed. No program can check copies that nobody told the brain about, snapshots
//! that a disk or a cloud provider keeps, or blocks a drive has set aside.

use crate::access::{Called, Labels, Name};
use crate::disk::{Backend, Io, open_private};
use crate::keys::{Header, KeyFile, Slot, found_in, parent, part};
use crate::rows::{Fact, KeyCopy, Page};
use crate::store::*;
use redb::{Database, Durability, ReadableTable};
use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Clone, Debug)]
pub struct CopyState {
    pub path: PathBuf,
    /// The last purge this copy is known to have followed.
    pub purges: u64,
    saved: u64,
    /// Held every key when last updated.
    pub current: bool,
    pub problem: Option<String>,
}

#[derive(Default)]
pub struct Copies(Vec<CopyState>);

impl Copies {
    /// `own` is the brain's own header, with the newest purge it can have seen. A copy that has seen more shows that the brain's files are from before it.
    pub fn new(rows: Vec<KeyCopy>, own: Header, io: &Arc<Io>) -> Result<Self> {
        let all: Vec<_> = rows
            .into_iter()
            .map(|c| CopyState {
                path: c.path.into(),
                purges: c.purges,
                saved: c.purges,
                current: false,
                problem: Some("not looked at yet".into()),
            })
            .collect();
        for c in &all {
            let Ok(Some(h)) = KeyFile::open(&c.path, io.clone()).and_then(|k| k.header()) else {
                continue;
            };
            if h.is_of(own) && h.purges > own.purges {
                return refuse(format!(
                    "keys_too_old: {} has followed {} purges and the brain's own keys only {}, so the brain's files are from before a purge. Put that copy of the keys back",
                    c.path.display(),
                    h.purges,
                    own.purges
                ));
            }
        }
        Ok(Self(all))
    }
    /// Copies whose rows are out of date, for the checkpoint to write.
    pub fn unsaved(&mut self) -> Vec<KeyCopy> {
        self.0
            .iter_mut()
            .filter(|c| c.purges != c.saved)
            .map(|c| {
                c.saved = c.purges;
                KeyCopy {
                    path: text(&c.path),
                    purges: c.purges,
                }
            })
            .collect()
    }
}

fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    (a.dev(), a.ino()) == (b.dev(), b.ino())
}
fn text(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}
/// Where a damaged key file waits while a copy takes its place.
pub fn set_aside(dir: &Path) -> PathBuf {
    dir.join("keys.damaged")
}

#[derive(Debug)]
pub struct Backup {
    pub applied: u64,
    pub rows: PathBuf,
    /// Copies that hold every key these rows need. One of them belongs to this backup.
    pub keys: Vec<PathBuf>,
    pub warnings: Vec<String>,
}
#[derive(Debug, Default)]
pub struct Restored {
    pub rows: u64,
    /// Pages and facts purged since the rows were copied.
    pub purged: usize,
    /// Pages made from a purged one. Who could read it can't be known any more, so nobody reads these until the owner says who may.
    pub closed: Vec<(String, String)>,
    /// Set when the keys are no newer than the rows. If something was purged since, these keys are an old copy, and it is back.
    pub warning: Option<String>,
}

impl Store {
    pub fn copies(&self) -> Vec<CopyState> {
        self.copies.lock().unwrap().0.clone()
    }
    fn dir(&self) -> Result<PathBuf> {
        Ok(std::fs::canonicalize(parent(&self.keys.path)?)?)
    }

    /// A copy is of use only while it is another file than the brain's own, outside its folder. A link can point back there, also one put in place later.
    fn apart(&self, copy: &KeyFile) -> io::Result<()> {
        let inside = || {
            Ok::<_, io::Error>(
                std::fs::canonicalize(&copy.path)?
                    .starts_with(std::fs::canonicalize(parent(&self.keys.path)?)?),
            )
        };
        if same_file(&copy.file.metadata()?, &self.keys.file.metadata()?) || inside()? {
            return Err(io::Error::other(
                "leads to the brain's own files, so it is lost with them",
            ));
        }
        Ok(())
    }

    /// Makes a copy of the keys at `path` and keeps it up to date from then on. Returns what is wrong with the place, if anything.
    pub fn add_key_copy(&self, path: &Path) -> Result<Option<String>> {
        let _one = self.copying.lock().unwrap();
        let Some(name) = path.file_name() else {
            return refuse("a copy of the keys needs a file name");
        };
        let folder = std::fs::canonicalize(parent(path)?)?;
        let path = folder.join(name);
        if path.to_str().is_none() {
            return refuse("the path of a copy must be UTF-8");
        }
        if folder.starts_with(self.dir()?) {
            return refuse("a copy of the keys inside the brain's own folder is lost with it");
        }
        if path.is_symlink() {
            return refuse(format!(
                "{} is a link. Name the file itself",
                path.display()
            ));
        }
        let there = std::fs::metadata(&path).ok();
        if self.copies().iter().any(|c| {
            c.path == path
                || there
                    .as_ref()
                    .zip(std::fs::metadata(&c.path).ok())
                    .is_some_and(|(a, b)| same_file(a, &b))
        }) {
            return refuse("this copy is known already");
        }
        let header = self.keys.whole_header()?;
        if there.is_some() {
            // One that an earlier call made, or that was forgotten, is taken up again. Anything else stays as it is.
            let old = KeyFile::open(&path, self.io.clone())?;
            if let Err(e) = self.apart(&old) {
                return refuse(format!("{} {e}", path.display()));
            }
            if old
                .header()?
                .is_none_or(|h| !h.is_of(header) || h.purges > header.purges)
            {
                return refuse(format!(
                    "{} exists and is not a copy of this brain's keys",
                    path.display()
                ));
            }
            self.keys.copy_to(&old, header, None)?;
        } else {
            self.keys.copy_new(&path, self.io.clone(), header)?;
        }
        self.write(Durability::Immediate, |w| {
            w.put_key_copy(&KeyCopy {
                path: text(&path),
                purges: header.purges,
            })?;
            self.copies.lock().unwrap().0.push(CopyState {
                path: path.clone(),
                purges: header.purges,
                saved: header.purges,
                current: false,
                problem: Some("not looked at yet".into()),
            });
            Ok(())
        })?;
        Ok(
            (std::fs::metadata(&folder)?.dev() == std::fs::metadata(self.dir()?)?.dev()).then(
                || {
                    format!(
                        "{} is on the same disk as the brain, so losing that disk loses both",
                        path.display()
                    )
                },
            ),
        )
    }
    /// Stops updating a copy. The file stays where it is, with the keys it holds.
    pub fn forget_key_copy(&self, path: &Path) -> Result<()> {
        let _one = self.copying.lock().unwrap();
        // Known by its real path. Its folder may be gone.
        let real = parent(path)
            .ok()
            .and_then(|f| std::fs::canonicalize(f).ok())
            .zip(path.file_name())
            .map(|(f, n)| f.join(n));
        let Some(known) = self
            .copies()
            .into_iter()
            .map(|c| c.path)
            .find(|p| p == path || Some(p) == real.as_ref())
        else {
            return refuse(format!(
                "{} is not a known copy of the keys",
                path.display()
            ));
        };
        self.write(Durability::Immediate, |w| {
            w.drop_key_copy(&text(&known))?;
            self.copies.lock().unwrap().0.retain(|c| c.path != known);
            Ok(())
        })
    }

    /// Brings every known copy up to date. One that is missing or can't be written is noted and never made anew: the disk it is on may only be
    /// away, with old keys on it.
    pub fn update_copies(&self) -> Result<()> {
        let _one = self.copying.lock().unwrap();
        self.update(false)
    }
    fn update(&self, all: bool) -> Result<()> {
        let (header, changed) = self.keys.changes()?;
        for c in self.copies() {
            let done = KeyFile::open(&c.path, self.io.clone()).and_then(|to| {
                self.apart(&to)?;
                match to.header()? {
                    Some(h) if h.is_of(header) && h.purges <= header.purges => {}
                    Some(h) if h.is_of(header) => return Err(io::Error::other("has followed purges this brain hasn't made")),
                    Some(_) => return Err(io::Error::other("holds the keys of another brain, or of one restored from the same backup")),
                    None => return Err(io::Error::other("is not a key file, or its beginning is damaged")),
                }
                self.keys.copy_to(&to, header, (c.current && !all).then_some(&changed))
            });
            if let Some(s) = self
                .copies
                .lock()
                .unwrap()
                .0
                .iter_mut()
                .find(|s| s.path == c.path)
            {
                s.current = done.is_ok();
                if done.is_ok() {
                    s.purges = header.purges;
                }
                s.problem = done.err().map(|e| e.to_string());
            }
        }
        Ok(())
    }
    /// What the purges made so far still wait for. Empty once every known copy has followed.
    pub fn unfinished_copies(&self) -> Result<Vec<String>> {
        let purges = self.keys.whole_header()?.purges;
        Ok(self
            .copies()
            .iter()
            .filter(|c| c.purges < purges)
            .map(|c| match &c.problem {
                Some(p) => format!("{}: {p}", c.path.display()),
                None => text(&c.path),
            })
            .collect())
    }

    /// Copies every row, still encrypted, as of now, and makes sure a current copy of the keys goes with it. The rows alone are not a backup.
    pub fn backup(&self, to: &Path) -> Result<Backup> {
        let known = self.copies();
        if known.is_empty() {
            return refuse(
                "no_key_copy: the rows can't be read without the keys, and no copy of the keys is known. Add one first, in a place that keeps no old versions",
            );
        }
        let folder = std::fs::canonicalize(parent(to)?)?;
        if folder.starts_with(self.dir()?) {
            return refuse("a backup inside the brain's own folder is lost with it");
        }
        if folder.join("keys.bin").exists() {
            return refuse(
                "there is a keys.bin in this folder, so a brain or a copy of the keys is here. Keep backups of the rows elsewhere",
            );
        }
        if known
            .iter()
            .any(|c| parent(&c.path).is_ok_and(|p| p == folder))
        {
            return refuse(
                "a copy of the keys is in this folder. Keep rows elsewhere: whoever keeps old backups of the rows would keep old keys with them",
            );
        }
        let view = self.snapshot()?;
        self.copy_rows(&view, to)?;
        // After the rows, so the copies hold every key the rows need.
        let _one = self.copying.lock().unwrap();
        self.update(true)?;
        let newest = view.counters.get("owner")?.map_or(1, |v| v.value()) - 1;
        let (mut keys, mut warnings) = (Vec::new(), Vec::new());
        for c in self.copies() {
            let bad = match &c.problem {
                Some(p) => Some(p.clone()),
                None => KeyFile::open(&c.path, self.io.clone())?
                    .check(newest, &[])?
                    .first()
                    .map(|o| format!("the key of page or fact {o} is damaged")),
            };
            match bad {
                Some(p) => warnings.push(format!("{} is not current: {p}", c.path.display())),
                None => keys.push(c.path),
            }
        }
        if keys.is_empty() {
            return refuse(format!(
                "no_current_key_copy: the rows are in {}, but they are not a backup without the keys. {}",
                to.display(),
                warnings.join(". ")
            ));
        }
        for f in std::iter::once(folder)
            .chain(known.iter().filter_map(|c| parent(&c.path).ok()))
            .collect::<BTreeSet<_>>()
        {
            for (path, purges) in found_in(&f, self.keys.whole_header()?.brain).unwrap_or_default()
            {
                if !known.iter().any(|c| c.path == path) {
                    warnings.push(format!("{} is an unknown copy of the keys, from after {purges} purges. It can still open pages purged since. Destroy it, or add it as a copy", path.display()));
                }
            }
        }
        Ok(Backup {
            applied: view.applied,
            rows: to.to_owned(),
            keys,
            warnings,
        })
    }
    fn copy_rows(&self, view: &Snapshot, to: &Path) -> Result<()> {
        // The copy must never hold a row under a key that a power loss can still take.
        self.keys.sync()?;
        let tmp = part(to);
        let _ = std::fs::remove_file(&tmp);
        let copy = Database::builder()
            .set_cache_size(64 << 20)
            .create_with_backend(Backend {
                file: open_private(&tmp)?,
                io: self.io.clone(),
            })?;
        macro_rules! table {
            ($name:expr, $from:expr, $size:expr) => {{
                let from = $from;
                let mut rows = from.iter()?.peekable();
                loop {
                    let mut tx = copy.begin_write()?;
                    tx.set_quick_repair(true);
                    let (mut table, mut bytes) = (tx.open_table($name)?, 0);
                    while bytes < 64 << 20
                        && let Some(row) = rows.next()
                    {
                        let (k, v) = row?;
                        table.insert(k.value(), v.value())?;
                        bytes += 100 + $size(v.value());
                    }
                    let more = rows.peek().is_some();
                    drop(table);
                    tx.commit()?;
                    if !more {
                        break;
                    }
                }
            }};
        }
        table!(ROWS, &view.unchecked().rows, |v: &[u8]| v.len());
        table!(LOOKUP, &view.unchecked().lookup, |_| 0);
        table!(COUNTERS, &view.counters, |_| 0);
        drop(copy);
        std::fs::rename(&tmp, to)?;
        Ok(gbrain_wal::fs::sync_dir_strict(&parent(to)?)?)
    }
}

/// Puts a brain back from a copy of the rows and a current copy of the keys. What was purged before the keys were last updated stays purged,
/// however old the rows are. Every row has been opened before this reports success. The new brain knows no copies of its keys yet.
pub fn restore(rows: &Path, keys: &Path, dir: &Path) -> Result<Restored> {
    if dir.exists() {
        return refuse("the destination exists");
    }
    if !keys.exists() {
        return refuse(format!(
            "keys_missing: {} is not there. The rows are not a backup without a copy of the keys",
            keys.display()
        ));
    }
    let tmp = part(dir);
    let clear = || -> Result<()> {
        if tmp.join("keys.bin").exists() {
            KeyFile::destroy(&tmp.join("keys.bin"))?;
        }
        if tmp.exists() {
            std::fs::remove_dir_all(&tmp)?;
        }
        Ok(())
    };
    clear()?;
    let build = || -> Result<Restored> {
        std::fs::create_dir_all(&tmp)?;
        let from = KeyFile::open(keys, Arc::default())?;
        from.copy_new(
            &tmp.join("keys.bin"),
            Arc::default(),
            Header {
                instance: from.new_instance()?,
                ..from.whole_header()?
            },
        )?;
        io::copy(
            &mut std::fs::File::open(rows)?,
            &mut open_private(&tmp.join("records.redb"))?,
        )?;
        let mut store = Store::open_as(&tmp, 64 << 20, Arc::default(), true)?;
        // The rows vouch for themselves. This checks the rest: the lookups and how the file hangs together.
        if !store.db.check_integrity()? {
            return refuse("backup_damaged: the copy of the rows is damaged");
        }
        let mut out = store.write(Durability::Immediate, |w| w.follow_keys())?;
        out.rows = store.open_every_row()?;
        drop(store);
        Store::open(&tmp, 64 << 20)?;
        Ok(out)
    };
    // redb panics on some kinds of damage.
    let out = std::panic::catch_unwind(std::panic::AssertUnwindSafe(build))
        .unwrap_or_else(|_| refuse("backup_damaged: the copy of the rows is damaged"))
        .inspect_err(|_| {
            let _ = clear();
        })?;
    std::fs::rename(&tmp, dir)?;
    gbrain_wal::fs::sync_dir_strict(&parent(dir)?)?;
    Ok(out)
}

/// Gives a brain whose own keys are missing or damaged a copy of them. What was there is destroyed only once the copy has opened the brain.
pub fn put_keys_back(dir: &Path, copy: &Path) -> Result<()> {
    let (keys, aside) = (dir.join("keys.bin"), set_aside(dir));
    if !dir.join("records.redb").exists() {
        return refuse("there is no brain here");
    }
    if keys.exists() {
        if std::fs::File::open(&keys)?.try_lock().is_err() {
            return refuse("another process has this brain open");
        }
        // An opened brain has nothing set aside, so these keys are a copy that an earlier attempt put here.
        if aside.exists() {
            KeyFile::destroy(&keys)?;
        } else {
            std::fs::rename(&keys, &aside)?;
        }
    }
    let result = KeyFile::open(copy, Arc::default())
        .and_then(|k| k.copy_new(&keys, Arc::default(), k.whole_header()?))
        .map_err(Error::from)
        .and_then(|()| Store::open(dir, 64 << 20).map(drop));
    if result.is_err() {
        if keys.exists() {
            KeyFile::destroy(&keys)?;
        }
        if aside.exists() {
            std::fs::rename(&aside, &keys)?;
        }
        gbrain_wal::fs::sync_dir_strict(dir)?;
    }
    result
}

impl Store {
    fn open_every_row(&self) -> Result<u64> {
        let view = self.snapshot()?;
        let (mut last, mut n) = (None, 0);
        for row in view.unchecked().rows.iter()? {
            let (at, value) = row?;
            let owner = owner_of(at.value());
            if last.is_none_or(|(o, _)| o != owner) {
                last = Some((
                    owner,
                    self.keys.get(owner)?.ok_or_else(|| {
                        Error::Storage(format!("a row of {owner} is left, and its key is erased"))
                    })?,
                ));
            }
            unseal::<serde::de::IgnoredAny>(&last.unwrap().1, at.value(), value.value()).map_err(
                |e| {
                    Error::Storage(format!(
                        "backup_damaged: a row of page or fact {owner} doesn't open: {e:?}"
                    ))
                },
            )?;
            n += 1;
        }
        Ok(n)
    }
}

fn owner_of(at: &[u8]) -> u64 {
    if at[0] == REQUESTS {
        number(&at[9..17])
    } else {
        number(&at[1..9])
    }
}

impl Writer<'_, '_> {
    /// Rows can be older than the keys. Removes what belongs to pages and facts purged since, as the purge did.
    fn follow_keys(&mut self) -> Result<Restored> {
        let keys = &self.r.store.keys;
        let (header, room) = (keys.whole_header()?, keys.owners()?);
        let newest = self.counters.get("owner")?.map_or(1, |v| v.value()) - 1;
        let (mut erased, mut unused) = (BTreeSet::new(), Vec::new());
        keys.each(room, |o, slot| match slot {
            Slot::Erased => {
                erased.insert(o);
            }
            Slot::Empty | Slot::Damaged if o > newest && o <= room => unused.push(o),
            _ => {}
        })?;
        // No row uses these, and an empty place would keep the brain from opening.
        for o in unused {
            keys.erase(o)?;
        }
        // Numbers used since the rows were copied are never given out again: some have no key any more, and the rest have one the original brain uses.
        let warning = (header.purges <= self.counters.get("purges")?.map_or(0, |v| v.value())).then(|| format!("these keys have followed {} purges, no more than the rows had when they were copied. If anything was purged after that, use the copy of the keys that has followed it, or it is back", header.purges));
        let next = self
            .counters
            .get("owner")?
            .map_or(1, |v| v.value())
            .max(room + 1);
        self.count("owner", next)?;
        let purges = self
            .counters
            .get("purges")?
            .map_or(0, |v| v.value())
            .max(header.purges);
        self.count("purges", purges)?;
        self.count("instance", header.instance)?;
        for (_, c) in self.r.children::<KeyCopy>(crate::keys::STORE)? {
            self.drop_key_copy(&c.path)?;
        }

        let mut gone = BTreeSet::new();
        for o in erased {
            for g in 1..REQUESTS {
                if self
                    .r
                    .rows
                    .range(&key(g, &[&o.to_be_bytes()])[..]..)?
                    .next()
                    .transpose()?
                    .is_some_and(|(k, _)| k.value()[0] == g && owner_of(k.value()) == o)
                {
                    gone.insert(o);
                }
            }
        }
        self.r
            .rows
            .retain_in(&[REQUESTS][..]..&[REQUESTS + 1][..], |at, _| {
                keys.read(owner_of(at)).is_ok_and(|s| s != Slot::Erased)
            })?;
        if gone.is_empty() {
            return Ok(Restored {
                warning,
                ..Restored::default()
            });
        }

        let (mut names, mut links, mut facts, mut stale) = (
            BTreeMap::<u64, Vec<(Name, Called)>>::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
        );
        let (mut origins, mut made) = (
            BTreeMap::<u64, Vec<Name>>::new(),
            BTreeMap::<u64, BTreeSet<u64>>::new(),
        );
        let (mut taken, mut inputs) = (BTreeMap::<Name, Vec<u64>>::new(), Vec::new());
        for item in self.r.lookup.iter()? {
            let (k, v) = item?;
            let (k, n) = (k.value(), |i: usize| number(&k.value()[i..i + 8]));
            let name = || -> Name { k[1..17].try_into().unwrap() };
            let old = match k[0] {
                SLUG if gone.contains(&v.value()) => {
                    names
                        .entry(v.value())
                        .or_default()
                        .insert(0, (name(), Called::Deleted));
                    true
                }
                OTHER_NAME if gone.contains(&n(17)) => {
                    names
                        .entry(n(17))
                        .or_default()
                        .push((name(), called(v.value())));
                    true
                }
                TAKEN => {
                    if gone.contains(&n(17)) {
                        origins.entry(n(17)).or_default().push(name());
                    }
                    taken.entry(name()).or_default().push(n(17));
                    false
                }
                FACT_TEXT => gone.contains(&n(17)),
                LINK_IN => {
                    if gone.contains(&n(1)) && !gone.contains(&n(9)) {
                        links.push((n(1), n(9), n(17)));
                    }
                    gone.contains(&n(9))
                }
                INPUT => {
                    if gone.contains(&n(1)) {
                        inputs.push((n(9), n(1)));
                    }
                    if gone.contains(&n(9)) {
                        made.entry(n(9)).or_default().insert(n(1));
                    }
                    gone.contains(&n(1))
                }
                FACT_OF_PAGE => {
                    if gone.contains(&n(1)) && !gone.contains(&n(9)) {
                        facts.push(n(9));
                    }
                    gone.contains(&n(1)) || gone.contains(&n(9))
                }
                _ => false,
            };
            if old {
                stale.push(k.to_vec());
            }
        }
        for k in &stale {
            self.r.lookup.remove(&k[..])?;
        }
        for o in &gone {
            self.drop_rows(*o)?;
        }
        for (to, from, id) in links {
            self.unlink(to, from, id)?;
        }
        for id in facts {
            let Some(f) = self.r.get::<Fact>(id, 0)? else {
                continue;
            };
            if gone.contains(&f.page) {
                self.drop_fact(id)?;
            } else {
                self.put(id, 0, &Fact { about: 0, ..f })?;
            }
        }
        let mut closed = BTreeSet::new();
        for (id, names) in names {
            let mut pages = made.remove(&id).unwrap_or_default();
            pages.extend(names.iter().filter_map(|n| taken.get(&n.0)).flatten());
            pages.remove(&id);
            closed.extend(pages.iter().copied());
            self.put_record(
                id,
                None,
                Some(Labels::unknown(
                    names,
                    origins.remove(&id).unwrap_or_default(),
                    pages,
                )),
            )?;
        }
        for (record, page) in inputs {
            self.release(record, page)?;
        }
        for id in &gone {
            self.review(*id, 2)?;
        }
        let mut left = Vec::new();
        for id in closed {
            if let Some(p) = self.r.get::<Page>(id, 0)? {
                left.push((p.source, p.slug));
            }
        }
        Ok(Restored {
            rows: 0,
            purged: gone.len(),
            closed: left,
            warning,
        })
    }
}
