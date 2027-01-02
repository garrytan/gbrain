//! The record store: one redb file with a row for each record, keyed lookups that hold numbers and hashes, and what a start needs of each page.

use crate::access::{Access, Caller, Rights};
use crate::disk::{Backend, Io, Shared, open_private};
use crate::files::Pages;
use crate::follow::{Commit, File as InGit, Followed};
use crate::log;
use crate::made_from::Unsettled;
use crate::rows::{
    Body, Change, Chunk, Fact, Link, Loading, Member, OtherNames, Page, Row, Settings, Source,
    TimelineEntry,
};
use crate::saved::{self, Saved, State};
use gbrain_contract::side_by_side;
use redb::{
    Database, Durability, ReadOnlyTable, ReadTransaction, ReadableDatabase, ReadableTable, Table,
    TableDefinition,
};
use roaring::RoaringBitmap;
use serde::{Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{File, TryLockError};
use std::io;
use std::path::{Path, PathBuf};

use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard};
use std::time::Duration;

pub(crate) const ROWS: TableDefinition<&[u8], &[u8]> = TableDefinition::new("rows");
pub(crate) const LOOKUP: TableDefinition<&[u8], u64> = TableDefinition::new("lookup");
/// `Saved` for each page, by its number.
pub(crate) const ACCESS: TableDefinition<u64, &[u8]> = TableDefinition::new("access");
pub(crate) const COUNTERS: TableDefinition<&str, u64> = TableDefinition::new("counters");
pub(crate) const IDENTITY: TableDefinition<&str, &[u8]> = TableDefinition::new("identity");

/// A name and what has it: a value of `Called`.
pub(crate) const NAME: u8 = 1;
pub(crate) const LINK_IN: u8 = 2;
pub(crate) const FACT_OF_PAGE: u8 = 3;
pub(crate) const FACT_TEXT: u8 = 4;
pub(crate) const WITHDRAWN: u8 = 5;
/// A purged text, for an import or a file.
pub(crate) const PURGED: u8 = 6;
const REQUEST: u8 = 7;
/// A page, and a row the brain made from its words.
pub(crate) const MADE_FROM: u8 = 8;
/// A name no page had yet, and the same.
pub(crate) const MADE_FROM_NAME: u8 = 9;
/// A name no page had yet, and a fact written on it.
pub(crate) const FACT_ON_NAME: u8 = 10;
/// The same, for a fact about it.
pub(crate) const FACT_ABOUT_NAME: u8 = 11;

/// A name no page had yet, and a link to it.
pub(crate) const LINK_TO_NAME: u8 = 12;
/// A save that Git doesn't have yet. 1 if it can't go there by itself.
pub(crate) const WAITS: u8 = 13;
/// What a file withdraws, and its row.
pub(crate) const WITHDRAWN_IN_FILE: u8 = 14;
/// A name of a private page, or what a fact says that stays private.
pub(crate) const KEPT_PRIVATE: u8 = 15;
/// A page that has other names.
pub(crate) const HAS_NAMES: u8 = 16;
/// In a copy: a page or fact that isn't as it was copied any more, or isn't there, and how new that is.
pub(crate) const TOUCHED: u8 = 17;

/// The name of a page that another one says it was made from, and that other one.
pub(crate) const NAMED_ORIGIN: u8 = 18;

/// Counter: the highest number that a page or fact of a copy came with.
pub(crate) const COPIED_TO: &str = "copied_to";

/// The store itself, as the owner of rows. Pages and facts are numbered from 1.
pub(crate) const STORE: u64 = 0;
/// Goes up with every change that an older program mustn't meet: here, in the log, in `not-in-git` or in the indexes. It's looked at first.
pub(crate) const FORMAT: u64 = 15;
/// Since this one a brain only got more: 11 is `created_at` and `updated_at` of pages, 12 what changed in a copy, 13 the names of origins, 14 those that are
/// links, 15 more ways to write one. It's opened, and what it hasn't is empty, but for those names, which are gathered then.
const OLDEST: u64 = 10;

pub type Result<T> = std::result::Result<T, Error>;
#[derive(Debug)]
pub enum Error {
    Io(io::Error),
    Storage(String),
    Refused(String),
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Self::Io(e) => e.fmt(f),
            Self::Storage(why) | Self::Refused(why) => why.fmt(f),
        }
    }
}
impl std::error::Error for Error {}
impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}
impl From<gbrain_git::Error> for Error {
    fn from(e: gbrain_git::Error) -> Self {
        Self::Storage(e.to_string())
    }
}
macro_rules! storage {
    ($($t:ty),*) => {$( impl From<$t> for Error { fn from(e: $t) -> Self { Self::Storage(e.to_string()) } } )*};
}
storage!(
    serde_json::Error,
    redb::StorageError,
    redb::TableError,
    redb::TransactionError,
    redb::CommitError,
    redb::DatabaseError,
    redb::SetDurabilityError
);
pub(crate) fn refuse<T>(why: impl Into<String>) -> Result<T> {
    Err(Error::Refused(why.into()))
}

/// How a name belongs to a page.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u64)]
pub enum Called {
    Now = 0,
    /// Its own, and the page is deleted.
    Deleted = 1,
    /// Another one: it had it before, or was given it.
    Also = 2,
}
impl Called {
    fn of(n: u64) -> Self {
        match n {
            0 => Self::Now,
            1 => Self::Deleted,
            _ => Self::Also,
        }
    }
}

/// Keyed hash of a name.
pub(crate) type Name = [u8; 16];

/// The same name in the same brain always gives the same bytes, and nobody without the brain's file can tell which name it was.
#[derive(Clone)]
pub(crate) struct Names([u8; 32]);
impl Names {
    pub fn hash(&self, parts: &[&str]) -> Name {
        let mut h = Sha256::new_with_prefix(self.0);
        for p in parts {
            h.update((p.len() as u64).to_le_bytes());
            h.update(p);
        }
        h.finalize()[..16].try_into().expect("16 of 32 bytes")
    }
    pub fn salt(&self) -> &[u8; 32] {
        &self.0
    }
    pub fn name(&self, source: &str, slug: &str) -> Name {
        self.hash(&["name", source, slug])
    }
}
pub(crate) fn hex(b: &[u8]) -> String {
    use std::fmt::Write;
    b.iter().fold(String::new(), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

/// Page rows stand alone, so reading all of them reads no text. Everything else a page owns lies together, so one save changes few disk pages and
/// one purge removes one range.
fn group(kind: u8) -> u8 {
    match kind {
        1 => 1,
        2..=9 => 2,
        20 => 3,
        30..=39 => 5,
        _ => 6,
    }
}
const REQUESTS: u8 = 6;
pub(crate) fn row_key(kind: u8, owner: u64, id: u64) -> [u8; 18] {
    let mut k = [0; 18];
    k[0] = group(kind);
    k[1..9].copy_from_slice(&owner.to_be_bytes());
    k[9] = kind;
    k[10..].copy_from_slice(&id.to_be_bytes());
    k
}
pub(crate) fn number(b: &[u8]) -> u64 {
    u64::from_be_bytes(b.try_into().expect("8 bytes"))
}
pub(crate) fn key(kind: u8, parts: &[&[u8]]) -> Vec<u8> {
    let mut k = vec![kind];
    for p in parts {
        k.extend_from_slice(p);
    }
    k
}
/// By which it's known that a request was made.
fn request_key(names: &Names, request: &str) -> Vec<u8> {
    key(REQUEST, &[&names.hash(&["request", request])])
}
pub(crate) fn link_key(to: u64, from: u64, id: u64) -> Vec<u8> {
    let parts = [to.to_be_bytes(), from.to_be_bytes(), id.to_be_bytes()];
    key(LINK_IN, &[&parts.concat()])
}
/// The end of the range of keys that start with `prefix`.
fn after(prefix: &[u8]) -> Vec<u8> {
    let mut e = prefix.to_vec();
    while let Some(b) = e.pop() {
        if b < 255 {
            e.push(b + 1);
            break;
        }
    }
    e
}

/// The parser stops at 128.
const DEEPEST: u32 = 100;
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
/// FNV-1a. One damaged byte always changes it.
fn sum(b: &[u8]) -> [u8; 4] {
    let add = |n: u32, b: &u8| (n ^ u32::from(*b)).wrapping_mul(0x0100_0193);
    b.iter().fold(0x811c_9dc5, add).to_be_bytes()
}
/// Puts a checksum at the end of a row, so a damaged one is never read as something else.
pub(crate) fn seal(mut row: Vec<u8>) -> Vec<u8> {
    row.extend(sum(&row));
    row
}
pub(crate) fn unseal(row: &[u8]) -> Option<&[u8]> {
    let (row, end) = row.split_last_chunk()?;
    (sum(row) == *end).then_some(row)
}
/// The first byte says how the rest is packed. 0 is not at all, the only way so far.
fn pack(row: &impl Serialize) -> Result<Vec<u8>> {
    let mut out = vec![0];
    out.extend(json(row)?);
    Ok(seal(out))
}
pub(crate) fn unpack<R: DeserializeOwned>(value: &[u8]) -> Result<R> {
    match unseal(value).and_then(<[u8]>::split_first) {
        Some((0, json)) => Ok(serde_json::from_slice(json)?),
        _ => Err(Error::Storage("damaged row".into())),
    }
}

/// The three tables that reads go to, open for reading or for writing.
pub trait Tables {
    type Rows: ReadableTable<&'static [u8], &'static [u8]>;
    type Lookup: ReadableTable<&'static [u8], u64>;
    type Access: ReadableTable<u64, &'static [u8]>;
    fn rows(&self) -> &Self::Rows;
    fn lookup(&self) -> &Self::Lookup;
    fn access(&self) -> &Self::Access;
}
macro_rules! tables {
    ($name:ident $(<$l:lifetime>)?, $bytes:ty, $lookup:ty, $access:ty) => {
        pub struct $name $(<$l>)? {
            pub(crate) rows: $bytes,
            pub(crate) lookup: $lookup,
            pub(crate) access: $access,
        }
        impl $(<$l>)? Tables for $name $(<$l>)? {
            type Rows = $bytes;
            type Lookup = $lookup;
            type Access = $access;
            fn rows(&self) -> &Self::Rows { &self.rows }
            fn lookup(&self) -> &Self::Lookup { &self.lookup }
            fn access(&self) -> &Self::Access { &self.access }
        }
    };
}
tables!(
    ReadTables,
    ReadOnlyTable<&'static [u8], &'static [u8]>,
    ReadOnlyTable<&'static [u8], u64>,
    ReadOnlyTable<u64, &'static [u8]>
);
tables!(
    WriteTables<'t>,
    Table<'t, &'static [u8], &'static [u8]>,
    Table<'t, &'static [u8], u64>,
    Table<'t, u64, &'static [u8]>
);

/// How many numbers of pages or facts one thread reads at a time.
const AT_ONCE: u64 = 1024;

impl Reader<ReadTables> {
    /// Every row of a kind that a page or fact has one of, read in many places at once, because a disk gives them one after the other much later. Each part
    /// gathers its own, in the order of the numbers, and so are the parts.
    pub fn gather<R: Row, P: Default + Send>(
        &self,
        see: impl Fn(&mut P, u64, R) -> Result<()> + Sync,
    ) -> Result<Vec<P>> {
        let all = [row_key(R::KIND, 0, 0).to_vec(), vec![group(R::KIND) + 1]];
        let last = (self.t.rows.range(&all[0][..]..&all[1][..])?.next_back()).transpose()?;
        let last = last.map_or(0, |(k, _)| number(&k.value()[1..9]));
        let parts = usize::try_from(last / AT_ONCE + 1).expect("a 64-bit machine");
        side_by_side(parts, |n| {
            let (from, mut part) = (n as u64 * AT_ONCE, P::default());
            self.scan((from, 0), Some(from + AT_ONCE - 1), |owner, _, row| {
                see(&mut part, owner, row).map(|()| true)
            })?;
            Ok(part)
        })
    }
}

/// Reads shared by snapshots and writers. None of them asks who may read; those in `reads.rs` do.
pub struct Reader<T> {
    pub(crate) names: Names,
    pub(crate) t: T,
}

impl<T: Tables> Reader<T> {
    pub fn get<R: Row>(&self, owner: u64, id: u64) -> Result<Option<R>> {
        let at = row_key(R::KIND, owner, id);
        let row = self.t.rows().get(&at[..])?;
        row.map(|v| unpack(v.value())).transpose()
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
        let mut rows = self.t.rows().range(&start[..]..&end[..])?;
        while let Some(item) = rows.next() {
            let (k, v) = item?;
            let (owner, kind, id) = (
                number(&k.value()[1..9]),
                k.value()[9],
                number(&k.value()[10..]),
            );
            if kind != R::KIND {
                // Jump over the page's other rows, which hold most of the text, to the next row of this kind.
                let to = row_key(R::KIND, owner + u64::from(kind > R::KIND), 0);
                if to[..] >= end[..] {
                    break;
                }
                rows = self.t.rows().range(&to[..]..&end[..])?;
            } else if !visit(owner, id, unpack(v.value())?)? {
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
    pub(crate) fn found(&self, at: &[u8]) -> Result<Option<u64>> {
        Ok(self.t.lookup().get(at)?.map(|v| v.value()))
    }
    /// The numbers at the end of the keys that start with this, and their values. `visit` returns false to stop.
    pub(crate) fn each_under(
        &self,
        prefix: &[u8],
        mut visit: impl FnMut(u64, u64) -> Result<bool>,
    ) -> Result<()> {
        for item in self.t.lookup().range(prefix..&after(prefix)[..])? {
            let (k, v) = item?;
            let k = k.value();
            if !visit(number(&k[k.len() - 8..]), v.value())? {
                break;
            }
        }
        Ok(())
    }
    pub(crate) fn keys_under(&self, prefix: &[u8]) -> Result<Vec<Vec<u8>>> {
        let all = self.t.lookup().range(prefix..&after(prefix)[..])?;
        all.map(|item| Ok(item?.0.value().to_vec())).collect()
    }
    pub(crate) fn under(&self, prefix: &[u8]) -> Result<Vec<u64>> {
        let mut out = Vec::new();
        self.each_under(prefix, |n, _| {
            out.push(n);
            Ok(true)
        })?;
        Ok(out)
    }
    /// The numbers of what is noted to have changed in a copy, after this one.
    pub(crate) fn touched_after(&self, number: u64, most: usize) -> Result<Vec<u64>> {
        let from = key(TOUCHED, &[&(number + 1).to_be_bytes()]);
        let all = self.t.lookup().range(&from[..]..&[TOUCHED + 1][..])?;
        all.take(most)
            .map(|item| Ok(self::number(&item?.0.value()[1..])))
            .collect()
    }
    /// Every request that was ever answered here, as `request_key` names it, and the salt of those names.
    pub fn requests(&self) -> Result<(String, Vec<String>)> {
        let hex = |bytes: &[u8]| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let all = self.t.lookup().range(&[REQUEST][..]..&[REQUEST + 1][..])?;
        let all = all.map(|item| Ok(hex(&item?.0.value()[1..])));
        Ok((hex(self.names.salt()), all.collect::<Result<_>>()?))
    }
    /// What was answered to this request. `Null` if it was made too long ago to know.
    pub fn answer_to(&self, request: &str) -> Result<Option<serde_json::Value>> {
        let Some((_, at)) = self.request_at(request)? else {
            return Ok(None);
        };
        let row = self.t.rows().get(&at[..])?;
        let row = row.map(|v| unpack::<crate::rows::Request>(v.value()));
        Ok(Some(row.transpose()?.unwrap_or_default().result))
    }
    /// The change it was made with, and where its answer is, if it's still there.
    fn request_at(&self, request: &str) -> Result<Option<(u64, Vec<u8>)>> {
        let known = request_key(&self.names, request);
        let lsn = self.found(&known)?;
        Ok(lsn.map(|n| (n, key(REQUESTS, &[&n.to_be_bytes(), &known[1..]]))))
    }
    /// Whether the commit with this save was seen.
    pub fn has_commit(&self, request: &str) -> Result<bool> {
        let at = self.request_at(request)?.map(|r| r.1).unwrap_or_default();
        let row = self.t.rows().get(&at[..])?;
        let row = row.map(|v| unpack::<crate::rows::Request>(v.value()));
        Ok(row.transpose()?.is_some_and(|row| row.result["commit"].is_string()))
    }
    pub(crate) fn was_answered(&self, request: &str) -> Result<bool> {
        Ok(self.found(&request_key(&self.names, request))?.is_some())
    }
    /// Keyed hashes from after this change: of words that were purged or withdrawn, and of what stays private. In a new store that `Writer::refuse_again`
    /// gave them, no file brings back or opens those either.
    pub fn refused(&self, after: u64) -> Result<Vec<Vec<u8>>> {
        let mut out = Vec::new();
        for kind in [PURGED, WITHDRAWN, KEPT_PRIVATE] {
            for item in self.t.lookup().range(&[kind][..]..&[kind + 1][..])? {
                let (k, lsn) = item?;
                if lsn.value() > after {
                    out.push(k.value().to_vec());
                }
            }
        }
        Ok(out)
    }
    /// Everything that a name stands for: live and deleted pages, and those that had it before or were given it.
    pub fn called(&self, source: &str, slug: &str) -> Result<Vec<(u64, Called)>> {
        self.called_by(&self.names.name(source, slug))
    }
    pub(crate) fn called_by(&self, name: &Name) -> Result<Vec<(u64, Called)>> {
        let mut out = Vec::new();
        self.each_under(&key(NAME, &[name]), |page, how| {
            out.push((page, Called::of(how)));
            Ok(true)
        })?;
        Ok(out)
    }
    /// The live page that was meant by this name: the one that has it, or else one that had it or was given it. A deleted page that is newer had it after that one, so then
    /// it was that. With `also_deleted`, a deleted one is given too.
    pub fn page_meant(&self, source: &str, slug: &str, also_deleted: bool) -> Result<Option<u64>> {
        let all = self.called(source, slug)?;
        if let Some(now) = all.iter().find(|c| c.1 == Called::Now) {
            return Ok(Some(now.0));
        }
        let (mut live, mut deleted) = (None, None);
        for (p, how) in all {
            match self.state(p)? {
                State::Live => live = Some(p),
                _ if how == Called::Deleted || also_deleted => deleted = Some(p),
                _ => {}
            }
        }
        let live = live.filter(|_| live > deleted);
        Ok(live.or(deleted.filter(|_| also_deleted)))
    }
    /// No page has this name now, and one that had it was private. Whoever still uses the name may not know that.
    pub fn was_private(&self, source: &str, slug: &str) -> Result<bool> {
        let known = self.found(&self.private_name(source, slug))?.is_some();
        Ok(known && self.page_at(source, slug)?.is_none())
    }
    /// Whether the page with this name is private, or the last one that had it was.
    pub fn is_private_name(&self, source: &str, slug: &str) -> Result<bool> {
        let page = self.page_at(source, slug)?;
        match page.map_or(Ok(None), |p| self.get::<Page>(p, 0))? {
            Some(p) => Ok(p.is_private()),
            None => self.was_private(source, slug),
        }
    }
    /// Whether Git will never have the newest save of this page, because it's private.
    pub(crate) fn stays_out(&self, p: &Page) -> Result<bool> {
        if p.waits == 0 || !p.is_private() {
            return Ok(false);
        }
        let source = self.get::<Source>(STORE, self.id_of(&["source", &p.source]))?;
        Ok(source.is_none_or(|s| s.private_to.is_empty()))
    }
    pub(crate) fn private_name(&self, source: &str, slug: &str) -> Vec<u8> {
        key(
            KEPT_PRIVATE,
            &[&self.names.hash(&["private page", source, slug])],
        )
    }
    pub(crate) fn names_at(&self, source: &str, slug: &str) -> u64 {
        self.id_of(&["other names", source, slug])
    }
    /// The other names of all pages that have some, deleted ones too. No file says them, so a new store gets them with `Writer::names_again`.
    pub fn other_names(&self) -> Result<Vec<OtherNames>> {
        let all = self.children(STORE)?.into_iter();
        let mut all: Vec<OtherNames> = all.map(|n| n.1).collect();
        for page in self.under(&[HAS_NAMES])? {
            if let Some(p) = self.get::<Page>(page, 0)? {
                all.push(OtherNames {
                    source: p.source,
                    slug: p.slug,
                    names: p.other_names,
                });
            }
        }
        Ok(all)
    }
    /// The live page of that name.
    pub fn page_at(&self, source: &str, slug: &str) -> Result<Option<u64>> {
        let all = self.called(source, slug)?;
        Ok(all.into_iter().find(|c| c.1 == Called::Now).map(|c| c.0))
    }
    /// Links to a page, as page and number.
    pub fn backlinks(&self, page: u64) -> Result<Vec<(u64, u64)>> {
        let prefix = key(LINK_IN, &[&page.to_be_bytes()]);
        let mut out = Vec::new();
        for item in self.t.lookup().range(&prefix[..]..&after(&prefix)[..])? {
            let (k, _) = item?;
            out.push((number(&k.value()[9..17]), number(&k.value()[17..])));
        }
        Ok(out)
    }
    /// Links that found no page of this name, as page and number.
    pub(crate) fn links_to_name(&self, source: &str, slug: &str) -> Result<Vec<(u64, u64)>> {
        let name = self.names.name(source, slug);
        let all = self.keys_under(&key(LINK_TO_NAME, &[&name]))?;
        let at = |k: &[u8]| {
            (
                number(&k[k.len() - 16..k.len() - 8]),
                number(&k[k.len() - 8..]),
            )
        };
        Ok(all.iter().map(|k| at(k)).collect())
    }
    /// Every link as (to, from, id), without its text.
    pub fn each_link(&self, mut visit: impl FnMut(u64, u64, u64)) -> Result<()> {
        for item in self.t.lookup().range(&[LINK_IN][..]..&[LINK_IN + 1][..])? {
            let (k, _) = item?;
            let k = k.value();
            visit(number(&k[1..9]), number(&k[9..17]), number(&k[17..]));
        }
        Ok(())
    }
    /// Facts written on a page or about it.
    pub fn facts_of(&self, page: u64) -> Result<Vec<u64>> {
        self.under(&key(FACT_OF_PAGE, &[&page.to_be_bytes()]))
    }
    pub(crate) fn saved(&self, id: u64) -> Result<Option<Saved>> {
        let row = self.t.access().get(id)?;
        row.map(|v| saved::decode(v.value())).transpose()
    }
    pub(crate) fn state(&self, id: u64) -> Result<State> {
        let row = self.t.access().get(id)?;
        row.map_or(Ok(State::Gone), |v| Ok(saved::decode(v.value())?.state))
    }
    /// Reads the disk pages that a save of a page will read or change, so that they are in memory when it does.
    pub(crate) fn warm(&self, change: &Change, request: Option<&str>) -> Result<()> {
        if let Some(r) = request {
            self.found(&request_key(&self.names, r))?;
        }
        let Change::PutPage { page, links, .. } = change else {
            return Ok(());
        };
        let id = self.page_at(&page.source, &page.slug)?.unwrap_or(0);
        let mut wanted = HashSet::new();
        for (slug, _) in links {
            if let Some(to) = self.page_at(&page.source, slug)? {
                wanted.insert(to);
                self.found(&link_key(to, id, 0))?;
            }
        }
        for o in &page.taken_from {
            self.called(&o.source, &o.slug)?;
        }
        if id == 0 {
            return Ok(());
        }
        for (n, l) in self.children::<Link>(id)? {
            if !wanted.contains(&l.to) {
                self.get::<Page>(l.to, 0)?;
                self.found(&link_key(l.to, id, n))?;
            }
        }
        for kind in [Page::KIND, Body::KIND, Chunk::KIND, TimelineEntry::KIND] {
            let from = row_key(kind, id, 0);
            for row in self.t.rows().range(&from[..]..&after(&from[..10])[..])? {
                row?;
            }
        }
        Ok(())
    }
    /// Members, sources and settings as they are in this step.
    pub fn read_access(&self) -> Result<Access> {
        fn all<R>(rows: Vec<(u64, R)>) -> impl Iterator<Item = R> {
            rows.into_iter().map(|r| r.1)
        }
        let members = all(self.children::<Member>(STORE)?);
        Ok(Access::new(
            members.map(|m: Member| (m.id.clone(), m)).collect(),
            all(self.children::<Source>(STORE)?).collect(),
            self.get::<Settings>(STORE, 0)?.unwrap_or_default(),
        ))
    }
}

/// What a save changed about a page.
pub(crate) struct Moved {
    pub page: u64,
    pub was: Option<Saved>,
    pub now: Option<Saved>,
}

/// The newest committed state, for search: who may read what, and the live pages by kind and by source.
#[derive(Default)]
pub struct Newest {
    pub access: Arc<Access>,
    pub by_kind: HashMap<String, RoaringBitmap>,
    by_source: HashMap<String, RoaringBitmap>,
    /// Those that are closed because of another page too.
    private: RoaringBitmap,
    quarantined: RoaringBitmap,
}
impl Newest {
    /// The numbers of all pages an answer to this caller may use.
    pub fn readable(&self, caller: &Caller) -> Arc<RoaringBitmap> {
        let rights = self.access.rights(caller);
        rights.map_or_else(Arc::default, |r| self.readable_by(&r))
    }
    pub fn readable_by(&self, rights: &Rights) -> Arc<RoaringBitmap> {
        let mut all = RoaringBitmap::new();
        for (source, pages) in &self.by_source {
            if self.access.is_archived(source) {
                continue;
            }
            if self.access.may_read(rights, source, true) {
                all |= pages;
            } else if self.access.may_read(rights, source, false) {
                all |= pages - &self.private;
            }
        }
        all -= &self.quarantined;
        Arc::new(all)
    }
    /// The same for one page.
    pub fn may_read(&self, rights: &Rights, page: u64) -> bool {
        u32::try_from(page).is_ok_and(|p| {
            let mut sources = self.by_source.iter().filter(|(_, pages)| pages.contains(p));
            !self.quarantined.contains(p)
                && sources.any(|(source, _)| {
                    let private = self.private.contains(p);
                    !self.access.is_archived(source)
                        && self.access.may_read(rights, source, private)
                })
        })
    }
    /// How many pages of a private source others can read once it's opened: those that aren't private themselves.
    pub fn unmarked_in(&self, source: &str) -> u64 {
        let pages = self.by_source.get(source);
        pages.map_or(0, |pages| (pages - &self.private).len())
    }
    fn put(&mut self, page: u64, s: &Saved, is_there: bool) {
        if s.state != State::Live {
            return;
        }
        for (pages, marked) in [
            (self.by_kind.entry(s.kind.clone()).or_default(), true),
            (self.by_source.entry(s.source.clone()).or_default(), true),
            (&mut self.private, s.is_for_its_owner()),
            (&mut self.quarantined, s.quarantined),
        ] {
            if marked && is_there {
                pages.insert(small(page));
            } else if marked {
                pages.remove(small(page));
            }
        }
    }
}
pub(crate) fn small(page: u64) -> u32 {
    u32::try_from(page).expect("fewer than four billion pages")
}

pub struct Store {
    pub(crate) db: Database,
    file: Arc<Backend>,
    pub(crate) names: Names,
    instance: u128,
    made: u128,
    pub io: Arc<Io>,
    pub(crate) answers_kept: u64,
    /// In a brain that follows Git.
    pub(crate) pages: Option<Arc<dyn Pages>>,
    newest: RwLock<Newest>,
    /// Pages whose text, names or fields have changed since the search indexes last took them.
    pub changed: Mutex<RoaringBitmap>,
    /// The same for facts. A number in it can also be a page's.
    pub changed_facts: Mutex<RoaringBitmap>,
    /// The same access as in `newest`, and its version. A read that holds `newest` can ask for it without waiting for a save.
    access: Mutex<(u64, Arc<Access>)>,
    pub(crate) writer: Mutex<()>,
    /// Last, so it is let go of when everything else is closed.
    _only: File,
}

/// A brain whose store is to be made: its number and salt (`Store::id` and `Store::salt`), and its newest change. The next one gets the number after.
pub struct New {
    pub brain: u128,
    pub salt: [u8; 32],
    pub applied: u64,
}

/// Held until the file is dropped. `busy` says that somebody else has it.
pub(crate) fn lock(at: &Path, busy: &str) -> Result<File> {
    let file = open_private(at)?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(TryLockError::WouldBlock) => refuse(busy),
        Err(TryLockError::Error(e)) => Err(e.into()),
    }
}
/// The same for a file that only one process has open. A program that this one has just started, such as Git, can hold it for a moment longer.
pub(crate) fn lock_soon(at: &Path, busy: &str) -> Result<File> {
    let mut tries = 20;
    loop {
        tries -= 1;
        match lock(at, busy) {
            Err(Error::Refused(_)) if tries > 0 => std::thread::sleep(Duration::from_millis(10)),
            r => return r,
        }
    }
}
/// One process at a time works in a brain's folder, also while its files are first made or replaced, so the lock is on a file that never is.
pub(crate) fn only_one(dir: &Path) -> Result<File> {
    std::fs::create_dir_all(dir)?;
    lock_soon(&dir.join("lock"), "another process has this brain open")
}
pub(crate) fn rows_in(dir: &Path) -> PathBuf {
    dir.join("records.redb")
}
pub(crate) fn random<const N: usize>() -> Result<[u8; N]> {
    let mut b = [0; N];
    io::Read::read_exact(&mut File::open("/dev/urandom")?, &mut b)?;
    Ok(b)
}

/// Makes an empty file with all tables, and a salt and number of its own.
pub(crate) fn make(at: &Path, io: &Arc<Io>, salt: &[u8; 32], instance: u128) -> Result<Database> {
    if at.exists() {
        std::fs::remove_file(at)?;
    }
    let file = Shared(Arc::new(Backend::new(open_private(at)?, io.clone())));
    let db = Database::builder().create_with_backend(file)?;
    let tx = db.begin_write()?;
    {
        tx.open_table(ROWS)?;
        tx.open_table(LOOKUP)?;
        tx.open_table(ACCESS)?;
        tx.open_table(COUNTERS)?.insert("format", FORMAT)?;
        let mut identity = tx.open_table(IDENTITY)?;
        identity.insert("salt", &salt[..])?;
        identity.insert("instance", &instance.to_be_bytes()[..])?;
        identity.insert("made", &random::<16>()?[..])?;
    }
    tx.commit()?;
    Ok(db)
}

pub(crate) fn open_rows(at: &Path, cache_bytes: usize, io: &Arc<Io>) -> Result<Database> {
    let file = Shared(Arc::new(Backend::new(open_private(at)?, io.clone())));
    Ok(Database::builder().set_cache_size(cache_bytes).create_with_backend(file)?)
}

/// A fixed point in time. Holding one never blocks a save, but it holds up the end of a purge.
pub struct Snapshot<'a> {
    pub(crate) store: &'a Store,
    pub(crate) reader: Reader<ReadTables>,
    pub applied: u64,
    /// The newest change that `Writer::only_here` was called for.
    pub(crate) only_here: u64,
    access_version: u64,
    pub(crate) tx: ReadTransaction,
}

impl Snapshot<'_> {
    /// Everything, whoever asks: for building indexes and tests. Nothing read this way may be given to a caller.
    pub fn unchecked(&self) -> &Reader<ReadTables> {
        &self.reader
    }
    pub(crate) fn counter(&self, name: &str) -> Result<u64> {
        let counters = self.tx.open_table(COUNTERS)?;
        Ok(counters.get(name)?.map_or(0, |v| v.value()))
    }
    pub(crate) fn access(&self) -> Result<Arc<Access>> {
        let (version, access) = self.store.access.lock().unwrap().clone();
        if version == self.access_version {
            Ok(access)
        } else {
            Ok(Arc::new(self.reader.read_access()?))
        }
    }
}

/// One change to the store, wholly there or not at all.
pub struct Writer<'t> {
    pub(crate) r: Reader<WriteTables<'t>>,
    pub(crate) counters: Table<'t, &'static str, u64>,
    pub(crate) access: Arc<Access>,
    pub(crate) access_changed: bool,
    pub(crate) changed: RoaringBitmap,
    changed_facts: RoaringBitmap,
    /// Pages and facts of which a row was written or dropped, whichever it was.
    touched: RoaringBitmap,
    pub(crate) moved: Vec<Moved>,
    pub(crate) unsettled: Unsettled,
    /// Something has been written since this was last set to false.
    pub(crate) wrote: bool,
    /// It applies a save, which Git doesn't have yet.
    pub(crate) saving: bool,
    /// The change was confirmed before, so it can't be refused.
    pub(crate) again: bool,
    pub(crate) pages: Option<Arc<dyn Pages>>,
    /// `Store::made`.
    pub(crate) made: u128,
}

impl Writer<'_> {
    pub fn reader(&self) -> &Reader<WriteTables<'_>> {
        &self.r
    }
    pub(crate) fn counter(&self, name: &str) -> Result<u64> {
        Ok(self.counters.get(name)?.map_or(0, |v| v.value()))
    }
    pub(crate) fn count(&mut self, name: &'static str, value: u64) -> Result<()> {
        self.wrote = true;
        self.counters.insert(name, value)?;
        Ok(())
    }
    pub(crate) fn next(&mut self, name: &'static str) -> Result<u64> {
        let n = self.counter(name)? + 1;
        self.count(name, n)?;
        Ok(n)
    }
    /// The number of the newest change in the store.
    pub fn applied(&self) -> Result<u64> {
        self.counter("applied")
    }
    pub(crate) fn put<R: Row>(&mut self, owner: u64, id: u64, row: &R) -> Result<()> {
        let (at, row) = (row_key(R::KIND, owner, id), pack(row)?);
        self.wrote = true;
        self.touches::<R>(owner);
        self.r.t.rows.insert(&at[..], &row[..])?;
        Ok(())
    }
    fn touches<R: Row>(&mut self, owner: u64) {
        if owner != STORE {
            self.touched.insert(small(owner));
        }
        if R::KIND == Fact::KIND {
            self.changed_facts.insert(small(owner));
        }
    }
    pub(crate) fn forget_touched(&mut self) {
        self.touched.clear();
    }
    /// Whoever brings a copy back asks what is different by now. A row that is only missing tells nobody whether it was deleted or lost.
    fn note_touched(&mut self) -> Result<()> {
        if self.touched.is_empty() || self.counter(COPIED_TO)? == 0 {
            return Ok(());
        }
        let now = self.next("touched")?;
        for id in std::mem::take(&mut self.touched) {
            self.note(&key(TOUCHED, &[&u64::from(id).to_be_bytes()]), now)?;
        }
        Ok(())
    }
    /// Whether it was there.
    pub(crate) fn drop_row<R: Row>(&mut self, owner: u64, id: u64) -> Result<bool> {
        let at = row_key(R::KIND, owner, id);
        self.wrote = true;
        self.touches::<R>(owner);
        let was_there = self.r.t.rows.remove(&at[..])?.is_some();
        Ok(was_there)
    }
    /// Every row a page or fact owns.
    pub(crate) fn drop_rows(&mut self, owner: u64) -> Result<()> {
        for group in [1, 2, 3] {
            let from = key(group, &[&owner.to_be_bytes()]);
            let rows = &mut self.r.t.rows;
            rows.retain_in(&from[..]..&after(&from)[..], |_, _| false)?;
        }
        self.wrote = true;
        self.touches::<Fact>(owner);
        Ok(())
    }
    pub(crate) fn note(&mut self, at: &[u8], value: u64) -> Result<()> {
        self.wrote = true;
        self.r.t.lookup.insert(at, value)?;
        Ok(())
    }
    /// The same, unless it's noted already.
    pub(crate) fn note_once(&mut self, at: &[u8], value: u64) -> Result<()> {
        if self.r.found(at)?.is_some() {
            return Ok(());
        }
        self.note(at, value)
    }
    /// Something is only in this store that neither Git nor the log can give another one, so it has to be written beside it soon.
    pub(crate) fn only_here(&mut self) -> Result<()> {
        let now = self.applied()? + 1;
        self.count("only_here", now)
    }
    pub(crate) fn unnote(&mut self, at: &[u8]) -> Result<()> {
        self.wrote = true;
        self.r.t.lookup.remove(at)?;
        Ok(())
    }
    pub(crate) fn reread_access(&mut self) -> Result<()> {
        self.access = Arc::new(self.r.read_access()?);
        self.access_changed = true;
        Ok(())
    }

    /// The answer already given to this request, if it was made before.
    pub(crate) fn answered(
        &self,
        request: &str,
        payload: &str,
    ) -> Result<Option<serde_json::Value>> {
        let Some((lsn, at)) = self.r.request_at(request)? else {
            return Ok(None);
        };
        // Applied once already, so it is never applied again, even when its answer is gone.
        let Some(row) = self.r.t.rows.get(&at[..])? else {
            return refuse(format!("already_applied: change {lsn}"));
        };
        let row: crate::rows::Request = unpack(row.value())?;
        if row.payload == payload {
            Ok(Some(row.result))
        } else {
            refuse(IDEMPOTENCY_CONFLICT)
        }
    }
    pub(crate) fn add_to_answer(
        &mut self,
        request: &str,
        name: &str,
        value: serde_json::Value,
    ) -> Result<()> {
        let at = self.r.request_at(request)?.map(|r| r.1).unwrap_or_default();
        let row = self.r.t.rows.get(&at[..])?;
        let row = row.map(|v| unpack::<crate::rows::Request>(v.value()));
        if let Some(mut row) = row.transpose()? {
            row.result[name] = value;
            self.r.t.rows.insert(&at[..], &pack(&row)?[..])?;
        }
        Ok(())
    }
    pub(crate) fn answer(
        &mut self,
        request: &str,
        payload: &str,
        lsn: u64,
        result: &serde_json::Value,
    ) -> Result<()> {
        let known = request_key(&self.r.names, request);
        let row = crate::rows::Request {
            payload: payload.into(),
            result: result.clone(),
        };
        let at = key(REQUESTS, &[&lsn.to_be_bytes(), &known[1..]]);
        self.r.t.rows.insert(&at[..], &pack(&row)?[..])?;
        self.note(&known, lsn)
    }
}

pub(crate) const IDEMPOTENCY_CONFLICT: &str = "idempotency_conflict";

impl Store {
    pub fn open(dir: &Path, cache_bytes: usize) -> Result<Self> {
        Self::open_with(dir, cache_bytes, Arc::default())
    }
    /// For a brain whose store is gone, though its log may be there: makes an empty one, or opens again what this began. It opens in no other way until
    /// `Writer::whole`.
    pub fn rebuild(dir: &Path, cache_bytes: usize, io: Arc<Io>, new: &New) -> Result<Self> {
        let store = Self::open_any(dir, cache_bytes, io, Some(new))?;
        let begun = store.snapshot()?.reader.get::<Loading>(STORE, 0)?.is_some();
        if !begun || store.id() != new.brain {
            return refuse("a_brain_is_there: only one that was begun is rebuilt");
        }
        Ok(store)
    }
    /// What `rebuild` began, whichever brain it's for.
    pub fn open_begun(dir: &Path, cache_bytes: usize) -> Result<Self> {
        let store = Self::open_any(dir, cache_bytes, Arc::default(), None)?;
        if store.snapshot()?.reader.get::<Loading>(STORE, 0)?.is_none() {
            return refuse("a_brain_is_there: only one that was begun is rebuilt");
        }
        Ok(store)
    }
    /// Whether there is a store that was made to the end. One that was begun can be opened with `rebuild` alone.
    pub fn is_whole(dir: &Path, cache_bytes: usize) -> Result<bool> {
        Ok(Self::if_whole(dir, cache_bytes, Arc::default())?.is_some())
    }
    /// Keeps everybody else from opening the brain in this folder, until the file is dropped.
    pub fn hold(dir: &Path) -> Result<File> {
        only_one(dir)
    }
    pub(crate) fn if_whole(dir: &Path, cache_bytes: usize, io: Arc<Io>) -> Result<Option<Self>> {
        if !rows_in(dir).exists() {
            return Ok(None);
        }
        let store = Self::open_any(dir, cache_bytes, io, None)?;
        let is_begun = store.snapshot()?.reader.get::<Loading>(STORE, 0)?.is_some();
        Ok((!is_begun).then_some(store))
    }
    pub(crate) fn open_with(dir: &Path, cache_bytes: usize, io: Arc<Io>) -> Result<Self> {
        let store = Self::open_any(dir, cache_bytes, io, None)?;
        if store.snapshot()?.reader.get::<Loading>(STORE, 0)?.is_some() {
            return refuse("half_loaded: this brain hasn't been built to the end");
        }
        Ok(store)
    }
    pub(crate) fn open_any(
        dir: &Path,
        cache_bytes: usize,
        io: Arc<Io>,
        loading: Option<&New>,
    ) -> Result<Self> {
        let only = only_one(dir)?;
        let at = rows_in(dir);
        if !at.exists() {
            // The store's file is made before its log. So this is what is left of a brain, and its last saves are in there.
            if loading.is_none_or(|n| n.applied == 0)
                && log::FILES.iter().any(|f| dir.join(f).exists())
            {
                return refuse(format!(
                    "records_missing: {} holds a brain's log but not its records.redb. Put that back, or build the store anew",
                    dir.display()
                ));
            }
            // Made beside its place, so a crash can't leave a half-made one there.
            let new = dir.join("records.new");
            let (brain, salt) = match loading {
                Some(n) => (n.brain, n.salt),
                None => (u128::from_be_bytes(random()?), random()?),
            };
            let db = make(&new, &io, &salt, brain)?;
            if let Some(n) = loading {
                let tx = db.begin_write()?;
                tx.open_table(COUNTERS)?.insert("applied", n.applied)?;
                let at = row_key(Loading::KIND, STORE, 0);
                (tx.open_table(ROWS)?).insert(&at[..], &pack(&Loading::default())?[..])?;
                tx.commit()?;
            }
            drop(db);
            io.put_in_place(&new, &at)?;
        }
        Self::open_file(&at, cache_bytes, io, only)
    }

    pub(crate) fn open_file(
        at: &Path,
        cache_bytes: usize,
        io: Arc<Io>,
        only: File,
    ) -> Result<Self> {
        let file = lock_soon(at, "another process has this brain open")?;
        let file = Shared(Arc::new(Backend::new(file, io.clone())));
        let walked = Arc::new(AtomicBool::new(false));
        let (seen, walks) = (io.clone(), walked.clone());
        let db = Database::builder()
            .set_cache_size(cache_bytes)
            .set_repair_callback(move |_| {
                if !walks.swap(true, Relaxed) {
                    seen.walks.fetch_add(1, Relaxed);
                }
            })
            .create_with_backend(file.clone())?;
        let tx = db.begin_read()?;
        let counters = tx.open_table(COUNTERS)?;
        let format = counters.get("format")?.map_or(0, |v| v.value());
        if format > FORMAT {
            return refuse(format!(
                "brain_newer: a newer version of GBrain wrote this brain (format {format}, and this one reads {FORMAT}). Nothing was changed. Open it with that version or a later one"
            ));
        }
        if format < OLDEST {
            return refuse(format!(
                "other_format: this brain's file has format {format}, and this version reads {OLDEST} to {FORMAT}. Nothing was changed. Open it with the version that wrote it"
            ));
        }
        let identity = tx.open_table(IDENTITY)?;
        let bytes = |name| -> Result<Vec<u8>> {
            let row = identity.get(name)?;
            row.map(|v| v.value().to_vec())
                .ok_or_else(|| Error::Storage(format!("the brain's file has no {name}")))
        };
        let size = |_| Error::Storage("the brain's file has a damaged identity".into());
        let names = Names(bytes("salt")?.try_into().map_err(size)?);
        let instance = u128::from_be_bytes(bytes("instance")?.try_into().map_err(size)?);
        let made = u128::from_be_bytes(bytes("made")?.try_into().map_err(size)?);
        let reader = Reader {
            names: names.clone(),
            t: read_tables(&tx)?,
        };
        let version = counters.get("access")?.map_or(0, |v| v.value());
        let newest = load(&reader)?;
        drop((identity, counters, reader, tx));
        // An older version would leave out what it doesn't know when it saves. And what a walk has found isn't in the file until a commit puts it there, so
        // without one every start would walk again until something is saved.
        if walked.load(Relaxed) && format == FORMAT {
            let mut tx = db.begin_write()?;
            tx.set_quick_repair(true);
            tx.open_table(COUNTERS)?.insert("format", FORMAT)?;
            tx.commit()?;
        }
        let store = Self {
            db,
            file: file.0,
            names,
            instance,
            made,
            io,
            answers_kept: 250_000,
            pages: None,
            access: Mutex::new((version, newest.access.clone())),
            newest: RwLock::new(newest),
            changed: Mutex::default(),
            changed_facts: Mutex::default(),
            writer: Mutex::default(),
            _only: only,
        };
        if format < FORMAT {
            store.write(Durability::Immediate, |w| {
                if format < 15 {
                    w.note_origins()?;
                }
                w.count("format", FORMAT)
            })?;
        }
        Ok(store)
    }

    /// This brain and no other.
    pub fn id(&self) -> u128 {
        self.instance
    }

    /// This store and no other: the one that a rebuild makes has a new number. Page numbers mean nothing beyond it, so an index has to go by this.
    pub fn made(&self) -> u128 {
        self.made
    }

    /// What its keyed hashes are made with. Whoever has it can test a guess of a text that was purged here.
    pub fn salt(&self) -> &[u8; 32] {
        self.names.salt()
    }

    /// How long each file of its log is at least. 0 if it hasn't had one.
    pub(crate) fn log_bytes(&self) -> Result<u64> {
        let counters = self.snapshot()?.tx.open_table(COUNTERS)?;
        Ok(counters.get("log")?.map_or(0, |v| v.value()))
    }

    pub fn newest(&self) -> RwLockReadGuard<'_, Newest> {
        self.newest.read().unwrap()
    }

    pub fn snapshot(&self) -> Result<Snapshot<'_>> {
        let tx = self.db.begin_read()?;
        let counters = tx.open_table(COUNTERS)?;
        let counter = |name| Ok::<_, Error>(counters.get(name)?.map_or(0, |v| v.value()));
        let (applied, access_version) = (counter("applied")?, counter("access")?);
        Ok(Snapshot {
            store: self,
            reader: Reader {
                names: self.names.clone(),
                t: read_tables(&tx)?,
            },
            applied,
            only_here: counter("only_here")?,
            access_version,
            tx,
        })
    }

    /// While no transaction is open that writes.
    pub(crate) fn between_saves<T>(&self, look: impl FnOnce() -> T) -> T {
        let _one = self.writer.lock().unwrap();
        look()
    }

    /// One transaction. `Durability::None` shows it to readers at once and leaves it to the next checkpoint to reach the disk.
    pub fn write<T>(
        &self,
        durability: Durability,
        change: impl FnOnce(&mut Writer) -> Result<T>,
    ) -> Result<T> {
        let one = self.writer.lock().unwrap();
        self.write_in(&one, durability, change)
    }
    fn write_in<T>(
        &self,
        _one: &MutexGuard<()>,
        durability: Durability,
        change: impl FnOnce(&mut Writer) -> Result<T>,
    ) -> Result<T> {
        let mut tx = self.db.begin_write()?;
        tx.set_durability(durability)?;
        // Saves redb's free-page map with each durable commit, so a restart after a kill doesn't walk the whole file.
        tx.set_quick_repair(matches!(durability, Durability::Immediate));
        let mut w = Writer {
            r: Reader {
                names: self.names.clone(),
                t: WriteTables {
                    rows: tx.open_table(ROWS)?,
                    lookup: tx.open_table(LOOKUP)?,
                    access: tx.open_table(ACCESS)?,
                },
            },
            counters: tx.open_table(COUNTERS)?,
            access: self.access.lock().unwrap().1.clone(),
            access_changed: false,
            changed: RoaringBitmap::new(),
            changed_facts: RoaringBitmap::new(),
            touched: RoaringBitmap::new(),
            moved: Vec::new(),
            unsettled: Unsettled::default(),
            wrote: false,
            saving: false,
            again: false,
            pages: self.pages.clone(),
            made: self.made,
        };
        let out = change(&mut w)?;
        w.settle_made_from()?;
        w.note_touched()?;
        let access = if w.access_changed {
            Some((w.next("access")?, w.access.clone()))
        } else {
            None
        };
        let moved = std::mem::take(&mut w.moved);
        let changed = std::mem::take(&mut w.changed);
        let changed_facts = std::mem::take(&mut w.changed_facts);
        drop(w);
        tx.commit()?;
        // The next writer waits for this, and this change isn't confirmed until it is done, so no confirmed change is missing from a search.
        if access.is_some() || !moved.is_empty() {
            self.update_newest(access, &moved);
        }
        if !changed.is_empty() {
            *self.changed.lock().unwrap() |= changed;
        }
        if !changed_facts.is_empty() {
            *self.changed_facts.lock().unwrap() |= changed_facts;
        }
        Ok(out)
    }
    fn update_newest(&self, access: Option<(u64, Arc<Access>)>, moved: &[Moved]) {
        let mut newest = self.newest.write().unwrap();
        if let Some(new) = access {
            *self.access.lock().unwrap() = new.clone();
            newest.access = new.1;
        }
        for m in moved {
            for (s, is_there) in [(&m.was, false), (&m.now, true)] {
                if let Some(s) = s {
                    newest.put(m.page, s, is_there);
                }
            }
        }
    }

    /// Makes everything applied so far durable. Costs the disk pages changed since the last one. `first` runs with no save under way. Saves wait while
    /// the pages are written, but not while the disk takes them in. One at a time.
    pub fn checkpoint(&self, first: impl FnOnce() -> Result<()>) -> Result<u64> {
        self.write_beside(|w| {
            first()?;
            let applied = w.applied()?;
            let old = key(
                REQUESTS,
                &[&applied.saturating_sub(self.answers_kept).to_be_bytes()],
            );
            w.r.t
                .rows
                .retain_in(&[REQUESTS][..]..&old[..], |_, _| false)?;
            Ok(applied)
        })
    }
    /// On disk once it returns. Saves go on while the disk takes it in.
    fn write_beside<T>(&self, change: impl FnOnce(&mut Writer) -> Result<T>) -> Result<T> {
        let one = self.writer.lock().unwrap();
        let change = |w: &mut Writer| change(w).inspect(|_| self.file.hold());
        let done = self
            .write_in(&one, Durability::Immediate, change)
            .inspect_err(|_| self.file.let_go());
        drop(one);
        self.file.finish()?;
        done
    }

    /// Follows one commit in Git: `None` if the store is at it already. Once this returns, the commit and every save before it are on disk, so a new page
    /// never has another number after a crash. One at a time, and not beside a checkpoint.
    pub fn follow(&self, commit: &Commit) -> Result<Option<Vec<Followed>>> {
        self.with_git(|w, lsn| w.follow(commit, lsn))
    }
    /// The files of a commit that is followed from nothing, some at a time, before `follow` notes it.
    pub fn put_files(&self, source: &str, files: &[InGit], at: &str) -> Result<Vec<Followed>> {
        let done = self.with_git(|w, lsn| w.put_files(source, files, at, true, lsn).map(Some))?;
        Ok(done.unwrap_or_default())
    }
    pub(crate) fn with_git(
        &self,
        files: impl FnOnce(&mut Writer, u64) -> Result<Option<Vec<Followed>>>,
    ) -> Result<Option<Vec<Followed>>> {
        self.write_beside(|w| {
            let lsn = w.applied()? + 1;
            let done = files(w, lsn)?;
            if done.is_some() {
                w.count("applied", lsn)?;
            }
            Ok(done)
        })
    }
}

fn read_tables(tx: &ReadTransaction) -> Result<ReadTables> {
    Ok(ReadTables {
        rows: tx.open_table(ROWS)?,
        lookup: tx.open_table(LOOKUP)?,
        access: tx.open_table(ACCESS)?,
    })
}

/// What a start reads.
fn load(r: &Reader<ReadTables>) -> Result<Newest> {
    let last = r.t.access.last()?.map_or(0, |(page, _)| page.value());
    let parts = usize::try_from(last / AT_ONCE + 1).expect("a 64-bit machine");
    let parts = side_by_side(parts, |n| {
        let (from, mut part) = (n as u64 * AT_ONCE, Newest::default());
        for item in r.t.access.range(from..from + AT_ONCE)? {
            let (page, row) = item?;
            part.put(page.value(), &saved::decode(row.value())?, true);
        }
        Ok::<_, Error>(part)
    })?;
    let mut newest = Newest {
        access: Arc::new(r.read_access()?),
        ..Newest::default()
    };
    for part in parts {
        newest.private |= part.private;
        newest.quarantined |= part.quarantined;
        for (all, some) in [(&mut newest.by_kind, part.by_kind), (&mut newest.by_source, part.by_source)] {
            for (name, pages) in some {
                *all.entry(name).or_default() |= pages;
            }
        }
    }
    Ok(newest)
}

pub use crate::reads::{Part, Remembered, Replaced, Way};

#[cfg(test)]
mod tests {
    use super::*;

    /// Otherwise the next one, which nobody finishes, would be told as done before it is on disk.
    #[test]
    fn a_checkpoint_that_fails_holds_no_other_commit() {
        let d = std::env::temp_dir().join(format!("held-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let s = Store::open(&d, 16 << 20).unwrap();
        let failed = s.write_beside::<()>(|_| {
            s.file.hold();
            refuse("no")
        });
        assert!(failed.is_err());
        let before = s.io.syncs.load(Relaxed);
        s.write(Durability::Immediate, |w| w.count("log", 1))
            .unwrap();
        let done = s.io.syncs.load(Relaxed);
        s.file.finish().unwrap();
        assert!(done > before && s.io.syncs.load(Relaxed) == done);
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn a_brain_of_an_older_format_is_opened_and_then_closed_to_older_versions() {
        let d = std::env::temp_dir().join(format!("format-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let with = |format: u64, d: &Path| {
            let s = Store::open(d, 16 << 20).unwrap();
            let tx = s.db.begin_write().unwrap();
            tx.open_table(COUNTERS)
                .unwrap()
                .insert("format", format)
                .unwrap();
            tx.commit().unwrap();
        };
        for older in OLDEST..FORMAT {
            with(older, &d);
            let s = Store::open(&d, 16 << 20).unwrap();
            let tx = s.db.begin_read().unwrap();
            let counters = tx.open_table(COUNTERS).unwrap();
            assert_eq!(counters.get("format").unwrap().unwrap().value(), FORMAT);
        }
        for (other, why) in [(FORMAT + 1, "brain_newer"), (OLDEST - 1, "other_format")] {
            let d = d.join(other.to_string());
            with(other, &d);
            let said = Store::open(&d, 16 << 20).err().unwrap().to_string();
            assert!(said.contains(why), "{said}");
        }
        std::fs::remove_dir_all(d).unwrap();
    }
}
