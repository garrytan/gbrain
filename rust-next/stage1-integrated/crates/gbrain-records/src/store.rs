//! The record store: one redb table of encrypted rows, one of lookups (numbers and keyed hashes only), one of counters.

use crate::access::{
    self, Access, Called, Caller, Labels, MadeFrom, Moved, Name, Newest, Pages, Rights,
};
use crate::backup::{Copies, set_aside};
use crate::disk::{Backend, Io, open_private};
use crate::keys::{Header, Key, KeyFile, LOG, STORE, Slot, brain_of, part};
use crate::rows::*;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use redb::{
    Database, Durability, ReadTransaction, ReadableDatabase, ReadableTable, Table, TableDefinition,
};
use serde::{Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

pub(crate) const ROWS: TableDefinition<&[u8], &[u8]> = TableDefinition::new("rows");
pub(crate) const LOOKUP: TableDefinition<&[u8], u64> = TableDefinition::new("lookup");
pub(crate) const COUNTERS: TableDefinition<&str, u64> = TableDefinition::new("counters");

pub(crate) const SLUG: u8 = 1;
pub(crate) const LINK_IN: u8 = 2;
pub(crate) const FACT_OF_PAGE: u8 = 3;
pub(crate) const FACT_TEXT: u8 = 4;
const WITHDRAWN: u8 = 5;
const PURGED: u8 = 6;
const REQUEST: u8 = 7;
const ERASE: u8 = 8;
/// A name a page had or was given, for what was made from it. A deleted page keeps its last one here.
pub(crate) const OTHER_NAME: u8 = 9;
/// A name and a page made from whatever has it, and a synthesized page and its inputs.
pub(crate) const TAKEN: u8 = 10;
pub(crate) const INPUT: u8 = 11;

pub type Result<T> = std::result::Result<T, Error>;
#[derive(Debug)]
pub enum Error {
    Io(io::Error),
    Storage(String),
    Refused(String),
}
impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}
impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Self::Storage(e.to_string())
    }
}
macro_rules! storage { ($($t:ty),*) => {$( impl From<$t> for Error { fn from(e: $t) -> Self { Self::Storage(e.to_string()) } } )*}; }
storage!(
    redb::StorageError,
    redb::TableError,
    redb::TransactionError,
    redb::CommitError,
    redb::DatabaseError,
    redb::SetDurabilityError,
    redb::CompactionError,
    gbrain_wal::WalError
);
pub(crate) fn refuse<T>(why: impl Into<String>) -> Result<T> {
    Err(Error::Refused(why.into()))
}

/// Page rows stand alone so a start reads only them. Everything else a page owns lies together, so one save changes few disk pages
/// and one purge removes one range.
const PAGES: u8 = 1;
const CONTENT: u8 = 2;
const FACTS: u8 = 3;
pub(crate) const REQUESTS: u8 = 6;
fn group(kind: u8) -> u8 {
    match kind {
        1 => PAGES,
        2..=9 => CONTENT,
        20 => FACTS,
        22 => 4,
        30..=35 => 5,
        _ => unreachable!(),
    }
}
fn row_key(kind: u8, owner: u64, id: u64) -> [u8; 18] {
    let mut k = [0; 18];
    k[0] = group(kind);
    k[1..9].copy_from_slice(&owner.to_be_bytes());
    k[9] = kind;
    k[10..].copy_from_slice(&id.to_be_bytes());
    k
}
pub(crate) fn number(b: &[u8]) -> u64 {
    u64::from_be_bytes(b.try_into().unwrap())
}
pub(crate) fn key(kind: u8, parts: &[&[u8]]) -> Vec<u8> {
    let mut k = vec![kind];
    for p in parts {
        k.extend_from_slice(p);
    }
    k
}
pub(crate) fn called(how: u64) -> Called {
    match how {
        0 => Called::Alias,
        1 => Called::Before,
        _ => Called::Deleted,
    }
}
/// The end of the range of keys that start with `prefix`.
pub(crate) fn after(prefix: &[u8]) -> Vec<u8> {
    let mut e = prefix.to_vec();
    while let Some(b) = e.pop() {
        if b < 255 {
            e.push(b + 1);
            break;
        }
    }
    e
}

/// Refuses what couldn't be read back: a number that isn't finite, and nesting past what the parser takes.
pub(crate) fn json(row: &impl Serialize) -> Result<Vec<u8>> {
    let out = serde_json::to_vec(row).map_err(|e| Error::Refused(format!("not_storable: {e}")))?;
    let (mut depth, mut deepest, mut in_text, mut escaped) = (0_u32, 0, false, false);
    for b in &out {
        match b {
            _ if escaped => escaped = false,
            b'\\' if in_text => escaped = true,
            b'"' => in_text = !in_text,
            b'{' | b'[' if !in_text => {
                depth += 1;
                deepest = deepest.max(depth);
            }
            b'}' | b']' if !in_text => depth -= 1,
            _ => {}
        }
    }
    if deepest > DEEPEST {
        return refuse(format!(
            "not_storable: nested {deepest} deep, and {DEEPEST} is the most"
        ));
    }
    Ok(out)
}
/// The parser stops at 128.
const DEEPEST: u32 = 100;

/// The first byte of the plain text says how the rest is packed. 0 is not at all, the only way so far.
fn seal(cipher_key: &Key, nonce: [u8; 24], at: &[u8], row: &impl Serialize) -> Result<Vec<u8>> {
    let mut plain = vec![0];
    plain.extend(json(row)?);
    let sealed = XChaCha20Poly1305::new(cipher_key.into())
        .encrypt(
            &XNonce::from(nonce),
            Payload {
                msg: &plain,
                aad: at,
            },
        )
        .map_err(|_| Error::Storage("encrypt".into()))?;
    let mut out = Vec::with_capacity(24 + sealed.len());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&sealed);
    Ok(out)
}
pub(crate) fn unseal<R: DeserializeOwned>(cipher_key: &Key, at: &[u8], value: &[u8]) -> Result<R> {
    let damaged = || Error::Storage("damaged row".into());
    let (nonce, body) = value.split_first_chunk::<24>().ok_or_else(damaged)?;
    let plain = XChaCha20Poly1305::new(cipher_key.into())
        .decrypt(&XNonce::from(*nonce), Payload { msg: body, aad: at })
        .map_err(|_| damaged())?;
    match plain.split_first() {
        Some((0, json)) => Ok(serde_json::from_slice(json)?),
        _ => Err(damaged()),
    }
}

/// Text normalised the way withdrawals compare it. The product's `fact_fingerprint_v2` goes here.
fn normal(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

pub struct Store {
    pub(crate) db: Database,
    pub(crate) keys: KeyFile,
    pub(crate) copies: Mutex<Copies>,
    /// Held while the copies of the keys are written. Saves don't wait for it.
    pub(crate) copying: Mutex<()>,
    salt: Key,
    pub io: Arc<Io>,
    /// Every nonce is this, random at each open, and a counter. A restored copy that shares keys with the original still never repeats one.
    opened: [u8; 16],
    nonce: AtomicU64,
    /// How many of the newest changes keep the answer they gave. That a request was made is kept for good.
    pub answers_kept: u64,
    newest: RwLock<Newest>,
    writer: Mutex<()>,
}

/// Reads shared by snapshots and writers. None of them asks who may read; `Snapshot::read_page` and those beside it do.
pub struct Reader<
    'a,
    T: ReadableTable<&'static [u8], &'static [u8]>,
    L: ReadableTable<&'static [u8], u64>,
> {
    pub(crate) store: &'a Store,
    pub(crate) rows: T,
    pub(crate) lookup: L,
}

impl<T: ReadableTable<&'static [u8], &'static [u8]>, L: ReadableTable<&'static [u8], u64>>
    Reader<'_, T, L>
{
    /// `None` when there is no such row, or its owner has been purged since this snapshot was taken.
    pub fn get<R: Row>(&self, owner: u64, id: u64) -> Result<Option<R>> {
        let at = row_key(R::KIND, owner, id);
        let Some(value) = self.rows.get(&at[..])? else {
            return Ok(None);
        };
        self.store
            .keys
            .get(owner)?
            .map(|k| unseal(&k, &at, value.value()))
            .transpose()
    }
    /// Rows of one kind in key order, from `(owner, id)` on. `visit` returns false to stop.
    pub fn scan<R: Row>(
        &self,
        from: (u64, u64),
        to_owner: Option<u64>,
        mut visit: impl FnMut(u64, u64, R) -> Result<bool>,
    ) -> Result<()> {
        let start = row_key(R::KIND, from.0, from.1);
        let end = match to_owner {
            Some(o) if o == from.0 => after(&start[..10]),
            Some(o) => row_key(R::KIND, o + 1, 0).to_vec(),
            None => after(&start[..1]),
        };
        let (mut last, mut rows) = (None, self.rows.range(&start[..]..&end[..])?);
        while let Some(item) = rows.next() {
            let (k, v) = item?;
            let (owner, kind, id) = (
                number(&k.value()[1..9]),
                k.value()[9],
                number(&k.value()[10..]),
            );
            if kind != R::KIND {
                // Jump over the page's other rows, which hold most of the text, to the next row of this kind.
                let to = row_key(R::KIND, if kind < R::KIND { owner } else { owner + 1 }, 0);
                if to[..] >= end[..] {
                    break;
                }
                rows = self.rows.range(&to[..]..&end[..])?;
                continue;
            }
            if last.is_none_or(|(o, _)| o != owner) {
                last = Some((owner, self.store.keys.get(owner)?));
            }
            if let Some((_, Some(cipher_key))) = &last
                && !visit(owner, id, unseal(cipher_key, k.value(), v.value())?)?
            {
                break;
            }
        }
        Ok(())
    }
    pub fn children<R: Row>(&self, owner: u64) -> Result<Vec<(u64, R)>> {
        let mut out = Vec::new();
        self.scan((owner, 0), Some(owner), |_, id, row| {
            out.push((id, row));
            Ok(true)
        })?;
        Ok(out)
    }
    fn found(&self, at: &[u8]) -> Result<Option<u64>> {
        Ok(self.lookup.get(at)?.map(|v| v.value()))
    }
    pub(crate) fn under(&self, prefix: &[u8]) -> Result<Vec<Vec<u8>>> {
        let end = after(prefix);
        self.lookup
            .range(prefix..&end[..])?
            .map(|i| Ok(i?.0.value().to_vec()))
            .collect()
    }
    pub fn page_at(&self, source: &str, slug: &str) -> Result<Option<u64>> {
        self.found(&key(SLUG, &[&self.store.hash(&[source, slug])]))
    }
    pub fn backlinks(&self, page: u64) -> Result<Vec<(u64, u64)>> {
        Ok(self
            .under(&key(LINK_IN, &[&page.to_be_bytes()]))?
            .iter()
            .map(|k| (number(&k[9..17]), number(&k[17..25])))
            .collect())
    }
    /// Every link as (to, from, id), without its text.
    pub fn each_link(&self, mut visit: impl FnMut(u64, u64, u64)) -> Result<()> {
        for item in self.lookup.range(&[LINK_IN][..]..&[LINK_IN + 1][..])? {
            let (k, _) = item?;
            let k = k.value();
            visit(number(&k[1..9]), number(&k[9..17]), number(&k[17..25]));
        }
        Ok(())
    }
    pub fn facts_of(&self, page: u64) -> Result<Vec<u64>> {
        Ok(self
            .under(&key(FACT_OF_PAGE, &[&page.to_be_bytes()]))?
            .iter()
            .map(|k| number(&k[9..17]))
            .collect())
    }
    pub fn is_purged(&self, source: &str, content_hash: &str) -> Result<bool> {
        Ok(self
            .found(&key(PURGED, &[&self.store.hash(&[source, content_hash])]))?
            .is_some())
    }
    pub(crate) fn pending_erases(&self) -> Result<Vec<u64>> {
        Ok(self
            .under(&[ERASE])?
            .iter()
            .map(|k| number(&k[1..9]))
            .collect())
    }
    fn read_access(&self) -> Result<Access> {
        fn all<R>(rows: Vec<(u64, R)>) -> Vec<R> {
            rows.into_iter().map(|r| r.1).collect()
        }
        Ok(Access::new(
            all(self.children(STORE)?),
            all(self.children(STORE)?),
            all(self.children(STORE)?),
            self.get(STORE, 0)?.unwrap_or_default(),
        ))
    }
    pub(crate) fn labels_of(&self, page: &Page) -> Labels {
        Labels::of(page, |slug| self.store.hash(&[&page.source, slug]))
    }
}
impl<T: ReadableTable<&'static [u8], &'static [u8]>, L: ReadableTable<&'static [u8], u64>> Pages
    for Reader<'_, T, L>
{
    fn labels(&self, page: u64) -> Result<Option<Arc<Labels>>> {
        if let Some(p) = self.get::<Page>(page, 0)? {
            return Ok(Some(self.labels_of(&p).into()));
        }
        if let Some(l) = self.get::<Left>(STORE, page)?.and_then(|l| l.labels) {
            return Ok(Some(l.into()));
        }
        // Purged after this snapshot was taken: its row is here, and the key is gone.
        Ok(self
            .rows
            .get(&row_key(Page::KIND, page, 0)[..])?
            .map(|_| Labels::closed().into()))
    }
    fn called(&self, name: &Name) -> Result<Vec<(u64, Called)>> {
        let mut out: Vec<_> = self
            .found(&key(SLUG, &[name]))?
            .map(|p| (p, Called::Now))
            .into_iter()
            .collect();
        let prefix = key(OTHER_NAME, &[name]);
        for item in self.lookup.range(&prefix[..]..&after(&prefix)[..])? {
            let (k, how) = item?;
            out.push((number(&k.value()[17..]), called(how.value())));
        }
        Ok(out)
    }
    fn inputs(&self, page: u64) -> Result<Vec<u64>> {
        Ok(self
            .under(&key(INPUT, &[&page.to_be_bytes()]))?
            .iter()
            .map(|k| number(&k[9..17]))
            .collect())
    }
}

pub type SnapshotReader<'a> = Reader<
    'a,
    redb::ReadOnlyTable<&'static [u8], &'static [u8]>,
    redb::ReadOnlyTable<&'static [u8], u64>,
>;
type WriteReader<'a, 't> =
    Reader<'a, Table<'t, &'static [u8], &'static [u8]>, Table<'t, &'static [u8], u64>>;

/// A fixed point in time. Holding one never blocks a writer.
pub struct Snapshot<'a> {
    reader: SnapshotReader<'a>,
    pub applied: u64,
    access_version: u64,
    access: OnceLock<Arc<Access>>,
    pub(crate) counters: redb::ReadOnlyTable<&'static str, u64>,
    _tx: ReadTransaction,
}
impl<'a> Snapshot<'a> {
    /// Everything, whoever asks: for importing, building indexes and tests. Nothing read this way may be given to a caller.
    pub fn unchecked(&self) -> &SnapshotReader<'a> {
        &self.reader
    }
    /// Allowed only if this snapshot and the newest committed state both allow it.
    pub fn read_page(&self, caller: &Caller, id: u64) -> Result<Option<Page>> {
        Ok(self.readable(caller, id)?.map(|r| r.1))
    }
    fn readable(&self, caller: &Caller, id: u64) -> Result<Option<(Rights, Page)>> {
        let Some(page) = self.reader.get::<Page>(id, 0)? else {
            return Ok(None);
        };
        let access = self.access()?;
        let Some(rights) = access.rights(caller) else {
            return Ok(None);
        };
        if !access.may_read(&rights, id, &self.reader.labels_of(&page), &self.reader)? {
            return Ok(None);
        }
        let now = self.reader.store.newest();
        Ok(match now.access.rights(caller) {
            Some(r) if now.may_read(&r, id)? => Some((rights, page)),
            _ => None,
        })
    }
    pub fn read_body(&self, caller: &Caller, id: u64) -> Result<Option<Body>> {
        if self.readable(caller, id)?.is_some() {
            self.reader.get(id, 0)
        } else {
            Ok(None)
        }
    }
    pub fn read_chunks(&self, caller: &Caller, id: u64) -> Result<Vec<Chunk>> {
        if self.readable(caller, id)?.is_some() {
            Ok(self.reader.children(id)?.into_iter().map(|c| c.1).collect())
        } else {
            Ok(Vec::new())
        }
    }
    pub fn read_versions(&self, caller: &Caller, id: u64) -> Result<Vec<(u64, Version)>> {
        let Some((rights, page)) = self.readable(caller, id)? else {
            return Ok(Vec::new());
        };
        let (access, own) = (self.access()?, self.reader.labels_of(&page));
        let now = self.reader.store.newest();
        let (now_rights, now_own) = (now.access.rights(caller), now.labels(id)?);
        let mut out = Vec::new();
        for (n, v) in self.reader.children::<Version>(id)? {
            let labels = self.reader.labels_of(&Page {
                source: page.source.clone(),
                slug: page.slug.clone(),
                kind: v.kind.clone(),
                frontmatter: v.frontmatter.clone(),
                ..Page::default()
            });
            let (Some(r), Some(p)) = (&now_rights, &now_own) else {
                break;
            };
            if access.may_read_version(
                &rights,
                id,
                &own,
                &labels,
                v.made_from.as_deref(),
                &self.reader,
            )? && now.access.may_read_version(
                r,
                id,
                p,
                &labels,
                v.made_from.as_deref(),
                &*now,
            )? {
                out.push((
                    n,
                    Version {
                        made_from: None,
                        ..v
                    },
                ));
            }
        }
        Ok(out)
    }
    fn access(&self) -> Result<Arc<Access>> {
        if let Some(a) = self.access.get() {
            return Ok(a.clone());
        }
        let newest = self.reader.store.newest.read().unwrap();
        let a = if newest.version == self.access_version {
            newest.access.clone()
        } else {
            drop(newest);
            Arc::new(self.reader.read_access()?)
        };
        Ok(self.access.get_or_init(|| a).clone())
    }
}

pub struct Writer<'a, 't> {
    pub(crate) r: WriteReader<'a, 't>,
    pub(crate) counters: Table<'t, &'static str, u64>,
    moved: Vec<Moved>,
    access: bool,
    /// Who asked for the change, if it isn't the brain's own.
    by: Option<Caller>,
    /// Set while a page is saved as a whole: whether anything written on it changed.
    saved: Option<bool>,
}

impl<'a> Writer<'a, '_> {
    fn next(&mut self, counter: &'static str) -> Result<u64> {
        let n = self.counters.get(counter)?.map_or(1, |v| v.value());
        self.counters.insert(counter, n + 1)?;
        Ok(n)
    }
    pub fn count(&mut self, name: &'static str, value: u64) -> Result<()> {
        self.counters.insert(name, value)?;
        Ok(())
    }
    /// A new owner. Its number and key are never used again.
    pub fn new_owner(&mut self) -> Result<u64> {
        let o = self.next("owner")?;
        self.r.store.keys.create(o)?;
        Ok(o)
    }
    pub fn put<R: Row>(&mut self, owner: u64, id: u64, row: &R) -> Result<()> {
        let store = self.r.store;
        let at = row_key(R::KIND, owner, id);
        let Some(cipher_key) = store.keys.get(owner)? else {
            return Err(Error::Storage("row for a purged owner".into()));
        };
        let value = seal(&cipher_key, store.nonce(), &at, row)?;
        self.r.rows.insert(&at[..], &value[..])?;
        Ok(())
    }
    /// Writes a page's row, the names it is found under and those it was made from.
    pub(crate) fn put_page(&mut self, id: u64, old: Option<&Page>, new: &Page) -> Result<()> {
        self.put(id, 0, new)?;
        let (page, new) = (new, self.r.labels_of(new));
        // The brain's own jobs may set a field without taking the page over from its writer. Somebody else's words do.
        let changed = self.saved == Some(true)
            || (self.saved.is_some() || self.by.as_ref().is_some_and(|c| !c.local))
                && old.is_some_and(|o| {
                    (&o.title, &o.frontmatter) != (&page.title, &page.frontmatter)
                });
        let old = old.map(|p| self.r.labels_of(p));
        self.index(id, old.as_ref(), Some(&new))?;
        // Records of purged pages that it was made from by a link, or that it names, or named until now.
        if changed {
            for r in self.purged_inputs(id)? {
                self.end_writer(r, id)?;
            }
        }
        for n in new.origin_names() {
            for (r, _) in self.r.called(&n)? {
                let Some(l) = self.record(r)?.filter(|_| r != id) else {
                    continue;
                };
                if l.kept_for().is_some_and(|p| p.contains(&id)) {
                    if changed {
                        self.end_writer(r, id)?;
                    }
                    continue;
                }
                // It didn't count when the page was saved, and a rename or a new tag doesn't change that.
                if self.saved.is_none()
                    && old
                        .as_ref()
                        .is_some_and(|o| o.origin_names().any(|m| m == n))
                {
                    continue;
                }
                self.join(r, l, id, &page.source, &new)?;
            }
        }
        for r in self.records_of(id, old.iter().flat_map(|o| o.origin_names()))? {
            self.release(r, id)?;
        }
        self.moved.push(Moved {
            page: id,
            labels: Some(new),
            inputs: None,
        });
        Ok(())
    }
    fn index(&mut self, id: u64, old: Option<&Labels>, new: Option<&Labels>) -> Result<()> {
        let keys = |p: &Labels| -> Vec<(Vec<u8>, u64)> {
            let (at, id) = (|kind, n: Name| key(kind, &[&n, &id.to_be_bytes()]), id);
            p.names()
                .map(|(n, how)| match how {
                    Called::Now => (key(SLUG, &[&n]), id),
                    Called::Alias => (at(OTHER_NAME, n), 0),
                    Called::Before => (at(OTHER_NAME, n), 1),
                    Called::Deleted => (at(OTHER_NAME, n), 2),
                })
                .chain(p.origin_names().map(|n| (at(TAKEN, n), 0)))
                .collect()
        };
        let (was, is) = (
            old.map(keys).unwrap_or_default(),
            new.map(keys).unwrap_or_default(),
        );
        for (k, _) in was.iter().filter(|w| !is.contains(w)) {
            self.r.lookup.remove(&k[..])?;
        }
        for (k, v) in is.iter().filter(|i| !was.contains(i)) {
            self.r.lookup.insert(&k[..], v)?;
        }
        Ok(())
    }
    /// Import: a page whose number the importer chose, without the rest of `PutPage`.
    pub fn load_page(&mut self, id: u64, page: &Page) -> Result<()> {
        self.put_page(id, None, page)
    }
    pub fn put_access<R: Row>(&mut self, id: &[&str], row: &R) -> Result<()> {
        self.access = true;
        self.put(STORE, self.access_id(id), row)
    }
    pub(crate) fn put_key_copy(&mut self, c: &KeyCopy) -> Result<()> {
        let id = self.access_id(&["key copy", &c.path]);
        self.put(STORE, id, c)
    }
    pub(crate) fn drop_key_copy(&mut self, path: &str) -> Result<()> {
        let id = self.access_id(&["key copy", path]);
        self.drop_row::<KeyCopy>(STORE, id)
    }
    fn access_id(&self, id: &[&str]) -> u64 {
        if id.is_empty() {
            0
        } else {
            number(&self.r.store.hash(id)[..8])
        }
    }
    pub(crate) fn drop_row<R: Row>(&mut self, owner: u64, id: u64) -> Result<()> {
        self.r.rows.remove(&row_key(R::KIND, owner, id)[..])?;
        Ok(())
    }
    pub(crate) fn drop_owner(&mut self, owner: u64) -> Result<()> {
        // Its key is erased after the next checkpoint. The rows remember which purge that was, so keys from before it are never taken for the current ones.
        let purges = self.r.store.keys.header()?.map_or(0, |h| h.purges) + 1;
        self.count("purges", purges)?;
        self.drop_rows(owner)?;
        self.r
            .lookup
            .insert(&key(ERASE, &[&owner.to_be_bytes()])[..], 0)?;
        Ok(())
    }
    pub(crate) fn drop_rows(&mut self, owner: u64) -> Result<()> {
        for group in [PAGES, CONTENT, FACTS, 4] {
            let (from, to) = (
                key(group, &[&owner.to_be_bytes()]),
                key(group, &[&(owner + 1).to_be_bytes()]),
            );
            self.r.rows.retain_in(&from[..]..&to[..], |_, _| false)?;
        }
        Ok(())
    }
    pub fn add_link(&mut self, from: u64, id: u64, link: &Link) -> Result<()> {
        self.put(from, id, link)?;
        if link.is_input() {
            self.add_input(from, link.to, id)?;
        }
        self.link_in(link.to, from, id)
    }
    pub fn add_input(&mut self, from: u64, to: u64, id: u64) -> Result<()> {
        self.r.lookup.insert(
            &key(
                INPUT,
                &[&from.to_be_bytes(), &to.to_be_bytes(), &id.to_be_bytes()],
            )[..],
            0,
        )?;
        Ok(())
    }
    pub fn link_in(&mut self, to: u64, from: u64, id: u64) -> Result<()> {
        self.r.lookup.insert(
            &key(
                LINK_IN,
                &[&to.to_be_bytes(), &from.to_be_bytes(), &id.to_be_bytes()],
            )[..],
            0,
        )?;
        Ok(())
    }
    fn drop_link(&mut self, from: u64, id: u64, to: u64) -> Result<()> {
        self.drop_row::<Link>(from, id)?;
        self.r.lookup.remove(
            &key(
                LINK_IN,
                &[&to.to_be_bytes(), &from.to_be_bytes(), &id.to_be_bytes()],
            )[..],
        )?;
        self.r.lookup.remove(
            &key(
                INPUT,
                &[&from.to_be_bytes(), &to.to_be_bytes(), &id.to_be_bytes()],
            )[..],
        )?;
        Ok(())
    }
    fn fact_keys(&self, id: u64, f: &Fact) -> Vec<Vec<u8>> {
        let mut out = vec![key(
            FACT_TEXT,
            &[
                &self.r.store.hash(&[&f.source, &normal(&f.text)]),
                &id.to_be_bytes(),
            ],
        )];
        for p in [f.page, f.about] {
            if p != 0 {
                out.push(key(FACT_OF_PAGE, &[&p.to_be_bytes(), &id.to_be_bytes()]));
            }
        }
        out
    }
    pub fn add_fact(&mut self, f: &Fact) -> Result<u64> {
        let id = self.new_owner()?;
        self.put(id, 0, f)?;
        for k in self.fact_keys(id, f) {
            self.r.lookup.insert(&k[..], 0)?;
        }
        Ok(id)
    }
    pub(crate) fn drop_fact(&mut self, id: u64) -> Result<()> {
        if let Some(f) = self.r.get::<Fact>(id, 0)? {
            for k in self.fact_keys(id, &f) {
                self.r.lookup.remove(&k[..])?;
            }
        }
        self.drop_owner(id)
    }
    fn matching_facts(&self, source: &str, subject: &str, text: &str) -> Result<Vec<u64>> {
        let mut out = Vec::new();
        for k in self.r.under(&key(
            FACT_TEXT,
            &[&self.r.store.hash(&[source, &normal(text)])],
        ))? {
            let id = number(&k[17..25]);
            if self
                .r
                .get::<Fact>(id, 0)?
                .is_some_and(|f| subject == "*" || f.subject == subject)
            {
                out.push(id);
            }
        }
        Ok(out)
    }
    fn existing(&self, source: &str, slug: &str) -> Result<(u64, Page)> {
        let Some(id) = self.r.page_at(source, slug)? else {
            return refuse(format!("no page {slug}"));
        };
        self.r
            .get(id, 0)?
            .map_or_else(|| refuse("purged"), |p| Ok((id, p)))
    }

    /// Drops a link to a page that is purged. That a page was made from it stays, as two numbers.
    pub(crate) fn unlink(&mut self, to: u64, from: u64, id: u64) -> Result<()> {
        if self.r.get::<Link>(from, id)?.is_some_and(|l| l.is_input()) {
            self.add_input(from, to, 0)?;
        }
        self.drop_link(from, id, to)
    }
    fn record(&self, id: u64) -> Result<Option<Labels>> {
        Ok(self.r.get::<Left>(STORE, id)?.and_then(|l| l.labels))
    }
    /// The records that count for a page under the names it says it was made from.
    fn records_of(&self, page: u64, names: impl Iterator<Item = Name>) -> Result<Vec<u64>> {
        let mut out = Vec::new();
        for n in names {
            for (id, _) in self.r.called(&n)? {
                if self
                    .record(id)?
                    .is_some_and(|l| l.kept_for().is_some_and(|p| p.contains(&page)))
                {
                    out.push(id);
                }
            }
        }
        Ok(out)
    }
    pub(crate) fn put_record(
        &mut self,
        id: u64,
        old: Option<&Labels>,
        new: Option<Labels>,
    ) -> Result<()> {
        self.index(id, old, new.as_ref())?;
        match &new {
            Some(l) => self.put(
                STORE,
                id,
                &Left {
                    labels: Some(l.clone()),
                },
            )?,
            None => self.drop_row::<Left>(STORE, id)?,
        }
        self.moved.push(Moved {
            page: id,
            labels: new,
            inputs: Some(Vec::new()),
        });
        Ok(())
    }
    /// Drops a record that no page needs any more, and then looks at those before it. A page depends on what it was made from and one step further.
    pub(crate) fn review(&mut self, id: u64, steps: u32) -> Result<()> {
        let Some(l) = self.record(id)? else {
            return Ok(());
        };
        let mut needed = false;
        for p in l.kept_for().into_iter().flatten() {
            needed |= self.r.get::<Page>(*p, 0)?.is_some();
            for q in self
                .record(*p)?
                .iter()
                .filter_map(|l| l.kept_for())
                .flatten()
            {
                needed |= self.r.get::<Page>(*q, 0)?.is_some();
            }
        }
        let before = self.records_of(id, l.origin_names())?;
        if !needed {
            self.put_record(id, Some(&l), None)?;
        }
        for b in before {
            if !needed {
                self.release(b, id)?;
            } else if steps > 0 {
                self.review(b, steps - 1)?;
            }
        }
        Ok(())
    }
    /// Keeps the record for a page that names the purged one, if it counts for whoever saves the page.
    fn join(
        &mut self,
        record: u64,
        l: Labels,
        page: u64,
        source: &str,
        new: &Labels,
    ) -> Result<bool> {
        let mut was_made = false;
        for (p, _) in self.r.called(&new.names().next().unwrap().0)? {
            was_made |= l.kept_for().is_some_and(|k| k.contains(&p));
        }
        let Some(unseen_by) = self.r.read_access()?.counts_for(
            record,
            &l,
            source,
            self.by.as_ref(),
            was_made,
            &self.r,
        )?
        else {
            return Ok(false);
        };
        let mut with = l.clone();
        with.keep_for(page, unseen_by.as_deref());
        self.put_record(record, Some(&l), Some(with))?;
        Ok(true)
    }
    /// The page's text was changed, so its first writer reads it no longer, unless it was that writer again.
    fn end_writer(&mut self, record: u64, page: u64) -> Result<()> {
        let Some(l) = self.record(record)?.filter(|l| !l.is_in(page)) else {
            return Ok(());
        };
        let me = self
            .by
            .as_ref()
            .map_or(Ok(None), |c| self.r.read_access().map(|a| a.rights(c)))?;
        if let Some(ended) = l.end_writer(page, me.as_ref().and_then(|r| r.me())) {
            self.put_record(record, Some(&l), Some(ended))?;
        }
        Ok(())
    }
    /// What the page as it is now was made from.
    fn made_from_now(&self, id: u64, page: &Page) -> Result<Vec<MadeFrom>> {
        let mut out: Vec<MadeFrom> = self.r.inputs(id)?.into_iter().map(|p| (None, p)).collect();
        for n in self.r.labels_of(page).deciding_names() {
            out.extend(
                self.r
                    .called(&n)?
                    .into_iter()
                    .map(|(p, how)| (Some((n, how)), p)),
            );
        }
        let mut kept = Vec::new();
        for (n, p) in out {
            if p != id && !kept.contains(&(n, p)) && self.r.labels(p)?.is_some_and(|l| l.is_in(id))
            {
                kept.push((n, p));
            }
        }
        Ok(kept)
    }
    /// Lets a page go from a record, unless the page, or what is left of it, still says in any way that it was made from the purged one.
    pub(crate) fn release(&mut self, record: u64, page: u64) -> Result<()> {
        if self.purged_inputs(page)?.contains(&record) {
            return Ok(());
        }
        if let Some(l) = self.r.labels(page)? {
            for n in l.origin_names() {
                if self.r.called(&n)?.iter().any(|(p, _)| *p == record) {
                    return Ok(());
                }
            }
        }
        let Some(old) = self.record(record)? else {
            return Ok(());
        };
        let mut new = old.clone();
        new.release(page);
        self.put_record(record, Some(&old), Some(new))?;
        self.review(record, 2)
    }
    /// Purged pages that a synthesized page was made from. Nothing links to them.
    fn purged_inputs(&self, page: u64) -> Result<Vec<u64>> {
        Ok(self
            .r
            .under(&key(INPUT, &[&page.to_be_bytes()]))?
            .iter()
            .filter(|k| number(&k[17..25]) == 0)
            .map(|k| number(&k[9..17]))
            .collect())
    }
    fn drop_purged_input(&mut self, page: u64, record: u64) -> Result<()> {
        self.r.lookup.remove(
            &key(
                INPUT,
                &[&page.to_be_bytes(), &record.to_be_bytes(), &[0; 8]],
            )[..],
        )?;
        Ok(())
    }
    /// Every page made from this one, while it is still there.
    fn made_from(&self, id: u64, p: &Labels) -> Result<BTreeSet<u64>> {
        let mut out = BTreeSet::new();
        for (n, _) in p.names() {
            out.extend(
                self.r
                    .under(&key(TAKEN, &[&n]))?
                    .iter()
                    .map(|k| number(&k[17..])),
            );
        }
        for (from, link) in self.r.backlinks(id)? {
            if self
                .r
                .get::<Link>(from, link)?
                .is_some_and(|l| l.is_input())
            {
                out.insert(from);
            }
        }
        out.remove(&id);
        Ok(out)
    }

    /// The live page of that name, if any. For what a page is made from, every page that has or had the name counts, so nobody has to guess which one
    /// was meant: deleted, renamed and purged ones restrict like the live one.
    fn link_targets(
        &self,
        source: &str,
        slug: &str,
        link: &Link,
        made_from: &[u64],
        page: Option<u64>,
    ) -> Result<Vec<u64>> {
        let mut to: Vec<u64> = self.r.page_at(source, slug)?.into_iter().collect();
        if link.is_input() {
            let mut found = !to.is_empty();
            for (p, _) in self.r.called(&self.r.store.hash(&[source, slug]))? {
                if to.contains(&p) || page == Some(p) {
                    continue;
                }
                found |= made_from.contains(&p) || self.r.get::<Page>(p, 0)?.is_some();
                to.push(p);
            }
            // A purged page alone is as if it had never been, except to what was made from it.
            if !found {
                return refuse(format!("input_missing: {slug}"));
            }
        }
        Ok(to)
    }

    pub fn applied(&self) -> Result<u64> {
        Ok(self.counters.get("applied")?.map_or(0, |v| v.value()))
    }
    /// The answer already given to this request, if it was made before.
    pub fn answered(&self, id: &str, change: &Change) -> Result<Option<serde_json::Value>> {
        let hash = self.r.store.hash(&[id]);
        let Some(lsn) = self.r.found(&key(REQUEST, &[&hash]))? else {
            return Ok(None);
        };
        let from = key(REQUESTS, &[&lsn.to_be_bytes()]);
        // Applied once already, so it is never applied again, even when its answer is gone.
        let Some(row) = self.r.rows.range(&from[..]..&after(&from)[..])?.next() else {
            return refuse(format!("already_applied: change {lsn}"));
        };
        let (at, row) = row?;
        let at = at.value();
        let Some(cipher_key) = self.r.store.keys.get(number(&at[9..17]))? else {
            return refuse("page_purged");
        };
        let row: Request = unseal(&cipher_key, at, row.value())?;
        if row.payload_sha256 == payload_sha256(change)? {
            Ok(Some(row.result))
        } else {
            refuse("idempotency_conflict")
        }
    }

    /// Applies one change. Every refusal comes before the first write, so a refused change leaves the transaction as it was. The same change on the same state always gives the same rows, so replaying the log is safe.
    pub fn apply(
        &mut self,
        change: &Change,
        lsn: u64,
        request: Option<&str>,
    ) -> Result<serde_json::Value> {
        let mut owner = STORE;
        let (by, what) = match change {
            Change::By { caller, change } => (Some(caller.clone()), &**change),
            c => (None, c),
        };
        self.by = by;
        self.saved = None;
        let result = match what {
            Change::By { .. } => return refuse("asked_for_twice"),
            Change::PutPage {
                page: new,
                body,
                chunks,
                links,
                entries,
                expected_revision,
                at,
            } => {
                let mut new = Page {
                    updated_lsn: lsn,
                    deleted_at: None,
                    ..new.clone()
                };
                let found = self.r.page_at(&new.source, &new.slug)?;
                let old = found.map_or(Ok(None), |id| self.r.get::<Page>(id, 0))?;
                if expected_revision.is_some()
                    && *expected_revision != old.as_ref().map(|p| p.revision.clone())
                {
                    return refuse("revision_conflict");
                }
                if self.r.is_purged(&new.source, &new.content_hash)? {
                    return refuse("page_purged");
                }
                if !new.frontmatter.is_object() && !new.frontmatter.is_null() {
                    return refuse("frontmatter_not_a_map");
                }
                let made_from = found.map_or(Ok(Vec::new()), |id| self.r.inputs(id))?;
                let to = links
                    .iter()
                    .map(|(slug, link)| {
                        self.link_targets(&new.source, slug, link, &made_from, found)
                    })
                    .collect::<Result<Vec<_>>>()?;
                let page = match found {
                    Some(id) => id,
                    None => self.new_owner()?,
                };
                if let Some(old) = &old {
                    // What only the command that set it, or a move, may change.
                    new.other_names = old.other_names.clone();
                    new.owner_only |= old.owner_only;
                    let was = self.r.get::<Body>(page, 0)?.unwrap_or_default();
                    new.versions = old.versions + 1;
                    self.saved = Some(was != *body);
                    if was != *body {
                        let v = Version {
                            revision: old.revision.clone(),
                            title: old.title.clone(),
                            kind: old.kind.clone(),
                            frontmatter: old.frontmatter.clone(),
                            content_hash: old.content_hash.clone(),
                            at: at.clone(),
                            reason: String::new(),
                            truth: was.truth,
                            timeline: was.timeline,
                            made_from: Some(self.made_from_now(page, old)?),
                        };
                        let id = self.next("version")?;
                        self.put(page, id, &v)?;
                        self.put(page, 0, body)?;
                    }
                } else {
                    self.saved = Some(true);
                    self.put(page, 0, body)?;
                }
                let had = self.r.children::<Chunk>(page)?;
                let same_text = old.as_ref().is_some_and(|o| o.title == new.title)
                    && had.len() == chunks.len()
                    && had.iter().zip(chunks).all(|((_, h), c)| h == c);
                new.text_lsn = if same_text {
                    old.as_ref().map_or(lsn, |o| o.text_lsn)
                } else {
                    lsn
                };
                self.saved = self.saved.map(|new| {
                    new || had.len() != chunks.len()
                        || had.iter().zip(chunks).any(|((_, h), c)| h.text != c.text)
                });
                for (i, c) in chunks.iter().enumerate() {
                    if had.get(i).is_none_or(|(_, h)| h != c) {
                        self.put(page, i as u64, c)?;
                    }
                }
                for (id, _) in had.iter().skip(chunks.len()) {
                    self.drop_row::<Chunk>(page, *id)?;
                }
                let mut had = self.r.children::<Link>(page)?;
                let (mut purged, mut linked) = (self.purged_inputs(page)?, false);
                for (to, link) in to
                    .into_iter()
                    .zip(links)
                    .flat_map(|(to, (_, link))| to.into_iter().map(move |to| (to, link)))
                {
                    if purged.contains(&to) {
                        purged.retain(|p| *p != to);
                        continue;
                    }
                    if let Some(l) = self.record(to)? {
                        let labels = self.r.labels_of(&new);
                        if l.kept_for().is_some_and(|p| p.contains(&page))
                            || self.join(to, l, page, &new.source, &labels)?
                        {
                            self.add_input(page, to, 0)?;
                        }
                        continue;
                    }
                    let link = Link { to, ..link.clone() };
                    if let Some(i) = had.iter().position(|(_, h)| *h == link) {
                        had.swap_remove(i);
                    } else {
                        let id = self.next("link")?;
                        self.add_link(page, id, &link)?;
                        linked = true;
                    }
                }
                self.saved = self.saved.map(|new| new || linked || !had.is_empty());
                for (id, l) in had {
                    self.drop_link(page, id, l.to)?;
                }
                for p in &purged {
                    self.drop_purged_input(page, *p)?;
                }
                let mut had = self.r.children::<TimelineEntry>(page)?;
                for e in entries {
                    if let Some(i) = had.iter().position(|(_, h)| h == e) {
                        had.swap_remove(i);
                    } else {
                        let id = self.next("entry")?;
                        self.put(page, id, e)?;
                        self.saved = self.saved.map(|_| true);
                    }
                }
                self.saved = self.saved.map(|new| new || !had.is_empty());
                for (id, _) in had {
                    self.drop_row::<TimelineEntry>(page, id)?;
                }
                let out = serde_json::json!({ "page": page, "revision": new.revision, "lsn": lsn });
                let inputs = self.r.inputs(page)?;
                self.put_page(page, old.as_ref(), &new)?;
                if let Some(m) = self.moved.last_mut() {
                    m.inputs = Some(inputs);
                }
                for p in purged {
                    self.release(p, page)?;
                }
                owner = page;
                out
            }
            Change::Rename { source, from, to } => {
                let (id, old) = self.existing(source, from)?;
                let name = self.r.store.hash(&[source, to]);
                if self.r.page_at(source, to)?.is_some() {
                    return refuse("slug_taken");
                }
                // A page that was only given this name now loses it to the page that takes it, and what was made from it has to follow.
                for (other, _) in self
                    .r
                    .called(&name)?
                    .into_iter()
                    .filter(|(p, how)| *how == Called::Alias && *p != id)
                {
                    let Some(p) = self.r.get::<Page>(other, 0)? else {
                        continue;
                    };
                    let mut new = p.clone();
                    for n in &mut new.other_names {
                        n.moved |= n.slug == *to;
                    }
                    self.put_page(other, Some(&p), &new)?;
                }
                let mut new = Page {
                    slug: to.clone(),
                    updated_lsn: lsn,
                    ..old.clone()
                };
                new.other_names.retain(|n| n.slug != *from && n.slug != *to);
                new.other_names.push(OtherName {
                    slug: from.clone(),
                    moved: true,
                });
                self.put_page(id, Some(&old), &new)?;
                owner = id;
                serde_json::json!({ "page": id, "lsn": lsn })
            }
            Change::SetFields {
                source,
                slug,
                fields,
            } => {
                let (id, old) = self.existing(source, slug)?;
                let mut new = Page {
                    updated_lsn: lsn,
                    ..old.clone()
                };
                let mut map = match new.frontmatter {
                    serde_json::Value::Object(m) => m,
                    _ => serde_json::Map::new(),
                };
                for (k, v) in fields {
                    if v.is_null() {
                        map.remove(k);
                    } else {
                        map.insert(k.clone(), v.clone());
                    }
                }
                new.frontmatter = map.into();
                self.put_page(id, Some(&old), &new)?;
                owner = id;
                serde_json::json!({ "page": id, "lsn": lsn })
            }
            Change::AddAlias {
                source,
                slug,
                alias,
            } => {
                let (id, old) = self.existing(source, slug)?;
                if self
                    .r
                    .called(&self.r.store.hash(&[source, alias]))?
                    .into_iter()
                    .any(|(p, _)| self.r.get::<Page>(p, 0).is_ok_and(|p| p.is_some()))
                {
                    return refuse("slug_taken");
                }
                let mut new = Page {
                    updated_lsn: lsn,
                    ..old.clone()
                };
                new.other_names.push(OtherName {
                    slug: alias.clone(),
                    moved: false,
                });
                self.put_page(id, Some(&old), &new)?;
                owner = id;
                serde_json::json!({ "page": id, "lsn": lsn })
            }
            Change::DeletePage { source, slug, at } => {
                let (id, old) = self.existing(source, slug)?;
                self.put_page(
                    id,
                    Some(&old),
                    &Page {
                        deleted_at: Some(at.clone()),
                        updated_lsn: lsn,
                        ..old.clone()
                    },
                )?;
                owner = id;
                serde_json::json!({ "page": id, "lsn": lsn })
            }
            Change::RestorePage { page: id } => {
                let Some(old) = self
                    .r
                    .get::<Page>(*id, 0)?
                    .filter(|p| p.deleted_at.is_some())
                else {
                    return refuse("not_deleted");
                };
                if self.r.page_at(&old.source, &old.slug)?.is_some() {
                    return refuse("slug_taken");
                }
                self.put_page(
                    *id,
                    Some(&old),
                    &Page {
                        deleted_at: None,
                        updated_lsn: lsn,
                        ..old.clone()
                    },
                )?;
                owner = *id;
                serde_json::json!({ "page": id, "lsn": lsn })
            }
            Change::PurgePage { page: id } => {
                let Some(old) = self.r.get::<Page>(*id, 0)? else {
                    return Ok(serde_json::json!({ "purged": id, "lsn": lsn }));
                };
                let labels = self.r.labels_of(&old);
                let (made, before) = (
                    self.made_from(*id, &labels)?,
                    self.records_of(*id, labels.origin_names())?,
                );
                let left = self.r.read_access()?.left_by(&labels, made);
                let mut hashes = vec![old.content_hash.clone()];
                self.r.scan((*id, 0), Some(*id), |_, _, v: Version| {
                    hashes.push(v.content_hash);
                    Ok(true)
                })?;
                for h in hashes {
                    let k = key(PURGED, &[&self.r.store.hash(&[&old.source, &h])]);
                    self.r.lookup.insert(&k[..], lsn)?;
                }
                for (link, l) in self.r.children::<Link>(*id)? {
                    self.drop_link(*id, link, l.to)?;
                }
                let inputs = self.purged_inputs(*id)?;
                for p in &inputs {
                    self.drop_purged_input(*id, *p)?;
                }
                for (from, link) in self.r.backlinks(*id)? {
                    self.unlink(*id, from, link)?;
                }
                // A fact belongs to the page it was written on, or to the page it is about if it was written on none.
                for f in self.r.facts_of(*id)? {
                    let fact = self.r.get::<Fact>(f, 0)?.unwrap_or_default();
                    if fact.page == *id || fact.page == 0 {
                        self.drop_fact(f)?;
                        continue;
                    }
                    self.r
                        .lookup
                        .remove(&key(FACT_OF_PAGE, &[&id.to_be_bytes(), &f.to_be_bytes()])[..])?;
                    self.put(f, 0, &Fact { about: 0, ..fact })?;
                }
                self.drop_owner(*id)?;
                self.put_record(*id, Some(&labels), Some(left))?;
                self.review(*id, 2)?;
                for p in inputs {
                    self.release(p, *id)?;
                }
                for b in before {
                    self.review(b, 1)?;
                }
                serde_json::json!({ "purged": id, "access_record_left": self.record(*id)?.is_some(), "lsn": lsn })
            }
            Change::PutFact {
                fact,
                page: origin,
                about,
            } => {
                let mut f = fact.clone();
                for (slot, slug) in [(&mut f.page, origin), (&mut f.about, about)] {
                    if let Some(s) = slug {
                        *slot = self.r.page_at(&f.source, s)?.unwrap_or(0);
                    }
                }
                for subject in [&f.subject, "*"] {
                    if self
                        .r
                        .found(&key(
                            WITHDRAWN,
                            &[&self.r.store.hash(&[&f.source, subject, &normal(&f.text)])],
                        ))?
                        .is_some()
                    {
                        return refuse("fact_withdrawn");
                    }
                }
                owner = self.add_fact(&f)?;
                serde_json::json!({ "fact": owner, "lsn": lsn })
            }
            Change::WithdrawFact {
                source,
                subject,
                text,
            }
            | Change::PurgeFact {
                source,
                subject,
                text,
            } => {
                let k = key(
                    WITHDRAWN,
                    &[&self.r.store.hash(&[source, subject, &normal(text)])],
                );
                self.r.lookup.insert(&k[..], lsn)?;
                let ids = self.matching_facts(source, subject, text)?;
                for id in &ids {
                    self.drop_fact(*id)?;
                }
                serde_json::json!({ "facts": ids.len(), "lsn": lsn })
            }
            Change::PutMember(m) => {
                if !access::is_id(&m.id) || !m.groups.iter().all(|g| access::is_id(g)) {
                    return refuse("invalid_member");
                }
                self.put_access(&["member", &m.id], m)?;
                serde_json::json!({ "lsn": lsn })
            }
            Change::PutRule(r) => {
                if !access::is_id(&r.id) || !access::is_prefix(&r.prefix) {
                    return refuse("invalid_rule");
                }
                let readers = access::readers(&serde_json::json!(r.readable_by));
                self.put_access(
                    &["rule", &r.source, &r.id],
                    &Rule {
                        readable_by: readers,
                        ..r.clone()
                    },
                )?;
                serde_json::json!({ "lsn": lsn })
            }
            Change::DropRule { source, id } => {
                self.access = true;
                let id = self.access_id(&["rule", source, id]);
                self.drop_row::<Rule>(STORE, id)?;
                serde_json::json!({ "lsn": lsn })
            }
            Change::PutSource(x) => {
                if !x
                    .closed
                    .iter()
                    .all(|c| c.is_empty() || access::is_prefix(c))
                {
                    return refuse("invalid_source");
                }
                self.put_access(&["source", &x.id], x)?;
                serde_json::json!({ "lsn": lsn })
            }
            Change::PutSettings(x) => {
                self.put_access(&[], x)?;
                serde_json::json!({ "lsn": lsn })
            }
        };
        if let Some(id) = request {
            let hash = self.r.store.hash(&[id]);
            let at = key(REQUESTS, &[&lsn.to_be_bytes(), &owner.to_be_bytes(), &hash]);
            let row = Request {
                payload_sha256: payload_sha256(change)?,
                result: result.clone(),
            };
            let cipher_key = self
                .r
                .store
                .keys
                .get(owner)?
                .ok_or(Error::Storage("request for a purged owner".into()))?;
            self.r.rows.insert(
                &at[..],
                &seal(&cipher_key, self.r.store.nonce(), &at, &row)?[..],
            )?;
            self.r.lookup.insert(&key(REQUEST, &[&hash])[..], lsn)?;
        }
        Ok(result)
    }
}

pub fn payload_sha256(change: &Change) -> Result<String> {
    Ok(Sha256::digest(serde_json::to_vec(change)?)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

/// Keys written since the last checkpoint reach the disk.
impl Drop for Store {
    fn drop(&mut self) {
        if self.keys.sync().is_err() {
            self.io.fail_after.store(0, Relaxed);
        }
    }
}

impl Store {
    pub fn open(dir: &Path, cache_bytes: usize) -> Result<Self> {
        Self::open_with(dir, cache_bytes, Arc::new(Io::default()))
    }

    pub fn open_with(dir: &Path, cache_bytes: usize, io: Arc<Io>) -> Result<Self> {
        Self::open_as(dir, cache_bytes, io, false)
    }
    /// `restoring`: the rows may come from another brain made from the same backup. If its keys differ, a row doesn't open.
    pub(crate) fn open_as(
        dir: &Path,
        cache_bytes: usize,
        io: Arc<Io>,
        restoring: bool,
    ) -> Result<Self> {
        std::fs::create_dir_all(dir)?;
        let (rows_at, keys_at) = (dir.join("records.redb"), dir.join("keys.bin"));
        let has_rows = rows_at.exists();
        let keys = match KeyFile::open(&keys_at, io.clone()) {
            Err(e) if e.kind() == io::ErrorKind::NotFound && !has_rows => {
                KeyFile::create_new(&keys_at, io.clone())?
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return refuse(format!(
                    "keys_missing: {} holds a brain's rows but no keys.bin. The rows can't be read without it, so they are not a backup on their own. Put a current copy of keys.bin back; a new one would not open them",
                    dir.display()
                ));
            }
            k => k?,
        };
        if keys.file.try_lock().is_err() {
            return refuse("another process has this brain open");
        }
        let damaged = |what: String| {
            refuse(format!(
                "keys_damaged: {} {what}. No key was changed. Put a current copy back",
                keys_at.display()
            ))
        };
        let (Some(header), Slot::Key(salt)) = (keys.header()?, keys.read(STORE)?) else {
            return damaged("has no readable beginning".into());
        };
        if (brain_of(&salt) >> 64) as u64 != header.brain {
            return damaged("has the beginning of another brain's".into());
        }
        if !has_rows && keys.owners()? > 0 {
            return refuse(format!(
                "rows_missing: {} holds a brain's keys but not its rows. Restore the rows from a backup",
                dir.display()
            ));
        }
        if !has_rows {
            // Made beside its place, so a crash can't leave a half-made one there.
            let tmp = part(&rows_at);
            if tmp.exists() {
                std::fs::remove_file(&tmp)?;
            }
            let db = Database::builder().create_with_backend(Backend {
                file: open_private(&tmp)?,
                io: io.clone(),
            })?;
            let tx = db.begin_write()?;
            tx.open_table(ROWS)?;
            tx.open_table(LOOKUP)?;
            let mut counters = tx.open_table(COUNTERS)?;
            counters.insert("brain", header.brain)?;
            counters.insert("instance", header.instance)?;
            drop(counters);
            tx.commit()?;
            drop(db);
            std::fs::rename(&tmp, &rows_at)?;
            gbrain_wal::fs::sync_dir_strict(dir)?;
        }
        let db = Database::builder()
            .set_cache_size(cache_bytes)
            .create_with_backend(Backend {
                file: open_private(&rows_at)?,
                io: io.clone(),
            })?;
        let opened = keys.random()?;
        let store = Self {
            db,
            keys,
            copies: Mutex::default(),
            copying: Mutex::default(),
            salt,
            io,
            opened,
            nonce: AtomicU64::new(0),
            answers_kept: 250_000,
            newest: RwLock::default(),
            writer: Mutex::new(()),
        };
        let view = store.snapshot()?;
        let counter = |name| Ok::<_, Error>(view.counters.get(name)?.map_or(0, |v| v.value()));
        if header.brain != counter("brain")?
            || !restoring && header.instance != counter("instance")?
        {
            return refuse(format!(
                "keys_of_another_brain: {} doesn't belong to the rows beside it",
                keys_at.display()
            ));
        }
        let (newest, unfinished) = (
            counter("owner")?.saturating_sub(1),
            view.reader.pending_erases()?,
        );
        if store.keys.owners()? < newest
            || header.purges + u64::from(!unfinished.is_empty()) < counter("purges")?
        {
            return refuse(format!(
                "keys_too_old: {} is older than the rows, or cut short",
                keys_at.display()
            ));
        }
        let bad = store.keys.check(newest, &unfinished)?;
        if let Some(first) = bad.first() {
            return damaged(format!(
                "has {} damaged keys, the first for page or fact {first}",
                bad.len()
            ));
        }
        *store.copies.lock().unwrap() = Copies::new(
            view.reader
                .children(STORE)?
                .into_iter()
                .map(|r| r.1)
                .collect(),
            Header {
                instance: counter("instance")?,
                purges: header.purges + u64::from(!unfinished.is_empty()),
                ..header
            },
            &store.io,
        )?;
        let mut state = Newest::default();
        state.version = view.access_version;
        state.access = Arc::new(view.reader.read_access()?);
        let mut inputs = std::collections::HashMap::<u64, Vec<u64>>::new();
        for k in view.reader.under(&[INPUT])? {
            inputs
                .entry(number(&k[1..9]))
                .or_default()
                .push(number(&k[9..17]));
        }
        view.reader.scan((0, 0), None, |page, _, p: Page| {
            state.set(Moved {
                page,
                labels: Some(view.reader.labels_of(&p)),
                inputs: inputs.remove(&page),
            });
            Ok(true)
        })?;
        for (page, l) in view.reader.children::<Left>(STORE)? {
            state.set(Moved {
                page,
                labels: l.labels,
                inputs: None,
            });
        }
        drop(view);
        *store.newest.write().unwrap() = state;
        // These keys open the brain, so what a crash left of others can go.
        for old in [part(&keys_at), set_aside(dir)] {
            if old.exists() {
                KeyFile::destroy(&old)?;
            }
        }
        Ok(store)
    }

    fn nonce(&self) -> [u8; 24] {
        let mut out = [0; 24];
        out[..16].copy_from_slice(&self.opened);
        out[16..].copy_from_slice(&self.nonce.fetch_add(1, Relaxed).to_le_bytes());
        out
    }

    /// A log record: which brain it belongs to and the number of its last change, readable, and the changes, encrypted with the log's key.
    pub fn seal_log(&self, last: u64, changes: &impl Serialize) -> Result<String> {
        let key = self
            .keys
            .get(LOG)?
            .ok_or(Error::Storage("the log key is missing".into()))?;
        Ok(format!("{:032x} {last} ", self.id())
            + &seal(&key, self.nonce(), &last.to_be_bytes(), changes)?
                .into_iter()
                .map(char::from)
                .collect::<String>())
    }
    /// `None` for a record whose changes are all in the store. After a purge those can't be read, and needn't be.
    pub fn unseal_log<T: DeserializeOwned>(&self, record: &str, applied: u64) -> Result<Option<T>> {
        let damaged = || Error::Storage("damaged log record".into());
        let (brain, rest) = record.split_once(' ').ok_or_else(damaged)?;
        if brain != format!("{:032x}", self.id()) {
            return refuse("this log belongs to another brain");
        }
        let (last, sealed) = rest.split_once(' ').ok_or_else(damaged)?;
        let last: u64 = last.parse().map_err(|_| damaged())?;
        if last <= applied {
            return Ok(None);
        }
        let sealed: Vec<u8> = sealed.chars().map(|c| c as u8).collect();
        unseal(
            &self.keys.get(LOG)?.ok_or_else(damaged)?,
            &last.to_be_bytes(),
            &sealed,
        )
        .map(Some)
    }

    pub fn id(&self) -> u128 {
        brain_of(&self.salt)
    }

    fn hash(&self, parts: &[&str]) -> [u8; 16] {
        let mut h = Sha256::new_with_prefix(self.salt);
        for p in parts {
            h.update((p.len() as u64).to_le_bytes());
            h.update(p);
        }
        h.finalize()[..16].try_into().unwrap()
    }

    /// The newest committed pages and rules, for search and for the check every read passes.
    pub fn newest(&self) -> std::sync::RwLockReadGuard<'_, Newest> {
        self.newest.read().unwrap()
    }

    pub fn snapshot(&self) -> Result<Snapshot<'_>> {
        let tx = self.db.begin_read()?;
        let counters = tx.open_table(COUNTERS)?;
        let counter = |name| Ok::<_, Error>(counters.get(name)?.map_or(0, |v| v.value()));
        let (applied, access_version) = (counter("applied")?, counter("access")?);
        Ok(Snapshot {
            reader: Reader {
                store: self,
                rows: tx.open_table(ROWS)?,
                lookup: tx.open_table(LOOKUP)?,
            },
            applied,
            access_version,
            access: OnceLock::new(),
            counters,
            _tx: tx,
        })
    }

    /// One transaction. `Durability::None` shows it to readers at once and leaves it to the next checkpoint to reach the disk.
    pub fn write<T>(
        &self,
        durability: Durability,
        change: impl FnOnce(&mut Writer) -> Result<T>,
    ) -> Result<T> {
        let _one = self.writer.lock().unwrap();
        let mut tx = self.db.begin_write()?;
        tx.set_durability(durability)?;
        // Saves redb's free-page map with each durable commit, so a restart after a kill doesn't walk the whole file.
        if matches!(durability, Durability::Immediate) {
            tx.set_quick_repair(true);
        }
        let mut w = Writer {
            r: Reader {
                store: self,
                rows: tx.open_table(ROWS)?,
                lookup: tx.open_table(LOOKUP)?,
            },
            counters: tx.open_table(COUNTERS)?,
            moved: Vec::new(),
            access: false,
            by: None,
            saved: None,
        };
        let out = change(&mut w)?;
        let moved = std::mem::take(&mut w.moved);
        let access = if w.access {
            Some((w.next("access")? + 1, w.r.read_access()?))
        } else {
            None
        };
        drop(w);
        // Keys go first: a durable row must never point at a key that a crash can lose.
        if matches!(durability, Durability::Immediate) {
            self.keys.sync()?;
        }
        tx.commit()?;
        // The next writer waits for this, and this change isn't confirmed until it is done, so no confirmed change is missing from a search or a read.
        if access.is_some() || !moved.is_empty() {
            let mut newest = self.newest.write().unwrap();
            let access = access.map(|(version, a)| {
                newest.version = version;
                a
            });
            newest.update(moved, access)?;
        }
        Ok(out)
    }

    /// Makes everything applied so far durable. Costs the disk pages changed since the last one.
    pub fn checkpoint(&self) -> Result<u64> {
        self.write(Durability::Immediate, |w| {
            let applied = w.applied()?;
            let old = key(
                REQUESTS,
                &[&applied.saturating_sub(self.answers_kept).to_be_bytes()],
            );
            w.r.rows
                .retain_in(&[REQUESTS][..]..&old[..], |_, _| false)?;
            for c in self.copies.lock().unwrap().unsaved() {
                w.put_key_copy(&c)?;
            }
            Ok(applied)
        })
    }

    pub fn pending_erases(&self) -> Result<Vec<u64>> {
        self.snapshot()?.reader.pending_erases()
    }

    /// Destroys the keys of purged owners, and replaces the log's key. Runs after the checkpoint that removed their rows, and again at start if it was cut short.
    pub fn erase(&self) -> Result<usize> {
        let owners = self.pending_erases()?;
        for o in &owners {
            self.keys.erase(*o)?;
        }
        self.keys.replace(LOG)?;
        let purges = self
            .snapshot()?
            .counters
            .get("purges")?
            .map_or(0, |v| v.value());
        self.keys.set_header(Header {
            purges,
            ..self.keys.whole_header()?
        })?;
        self.keys.sync()?;
        Ok(owners.len())
    }
    pub fn erased(&self) -> Result<()> {
        self.write(Durability::Immediate, |w| {
            let end = [ERASE + 1];
            w.r.lookup.retain_in(&[ERASE][..]..&end[..], |_, _| false)?;
            Ok(())
        })
    }
    pub fn compact(&mut self) -> Result<bool> {
        Ok(self.db.compact(redb::CompactionMode::Balanced)?)
    }
    pub fn stats(&self) -> Result<String> {
        Ok(format!("{:?}", self.db.begin_write()?.stats()?))
    }
}
