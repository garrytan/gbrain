//! Search indexes for a brain's pages, facts and takes. The record store holds the text, so the keyword index can be made from it again at any
//! time. The embeddings are only here: without these files a brain loses nothing that anybody wrote, but has to pay for them once more.
//!
//! - **An entry names a page by its number and `text_lsn`,** the save that last changed its text. The caller checks both against the page's
//!   row before it shows a hit.
//! - **The indexes know nothing about access.** A search ranks within a bitmap of page numbers, and what it finds, in what order and with
//!   what scores, depends on those pages alone. How long it takes can depend on the others.
//! - **A put is found at once** and is on disk after the next `flush`. After a crash the caller puts again what its log still holds.
//! - **After `open`, the caller compares** its pages with `pages` and the `version`s here, puts what differs, purges what it doesn't have,
//!   then calls `checked`. Until then every search says that it may be incomplete.
//! - **A text is embedded once.** For a page's new text `take_vectors` finds the vectors of what stayed the same, and after the store was
//!   rebuilt those of every text it had before. Only the others need a call to the model.
//!
//! After a purge no index file in use holds anything of the page's words or vectors. Disk blocks that the filesystem has freed keep their
//! old content until they are used again: hashes of words, not the words.

#![forbid(unsafe_code)]

pub mod files;
pub mod keywords;
pub mod quantize;
mod segment;
pub mod vectors;
pub mod words;

use files::{Dir, Handle, Watch};
use keywords::Keywords;
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashSet};
use std::io::{self, ErrorKind};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use vectors::Vectors;
pub use vectors::{Of, Origin};

/// Page numbers. Facts have numbers from the same sequence, so no page and fact share one.
pub type Pages = roaring::RoaringBitmap;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Hit {
    pub page: u32,
    pub text_lsn: u64,
    /// The chunk or take within the page.
    pub number: u32,
    pub score: f64,
    /// How much of the question's words the chunk has, a rare word counting for more: 1 if it has them all. A vector hit always has 1.
    pub share: f64,
}

pub(crate) fn best_first(a: &Hit, b: &Hit) -> Ordering {
    b.score.total_cmp(&a.score).then(a.page.cmp(&b.page)).then(a.number.cmp(&b.number))
}

/// The answer to a search.
#[derive(Clone, Debug, PartialEq)]
pub struct Found {
    pub hits: Vec<Hit>,
    /// False if the index hasn't been compared with the store since it was opened, or a file turned out to be damaged. The hits are real,
    /// but others may be missing.
    pub complete: bool,
}

/// The keyword index, and one vector index for each embedding column.
pub struct Indexes {
    dir: Dir,
    text: Keywords,
    columns: BTreeMap<String, Vectors>,
    checked: AtomicBool,
    /// Held for as long as the indexes are open.
    _lock: Handle,
}

impl Indexes {
    /// Opens the indexes in `dir`, or starts empty ones. `columns` names each embedding column and its number of dimensions: one for every
    /// column of chunks, and one each for facts and takes. Only one process can have them open.
    ///
    /// No embedding is ever removed here. A column on disk that isn't named, or that was made for another brain or number of dimensions, is an
    /// error: it can't stay unnoticed either, because no purge would reach it. To drop a column, delete its directory while nothing has it open.
    pub fn open(dir: &Path, of: Of, columns: &[(&str, usize)]) -> io::Result<Self> {
        Self::open_watched(dir, of, columns, None)
    }

    pub fn open_watched(dir: &Path, of: Of, columns: &[(&str, usize)], watch: Option<Watch>) -> io::Result<Self> {
        let mut named = HashSet::new();
        for (column, _) in columns {
            if column.is_empty() || !column.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') || !named.insert(format!("vectors-{column}")) {
                return Err(io::Error::new(ErrorKind::InvalidInput, format!("bad column name {column:?}, or named twice")));
            }
        }
        let dir = Dir::open(dir, watch)?;
        let lock = dir.lock()?;
        if let Some(name) = dir.names()?.iter().find(|n| n.starts_with("vectors-") && !named.contains(*n)) {
            return Err(io::Error::new(ErrorKind::InvalidInput, format!("{name} isn't one of the columns named. Name it, or move it elsewhere")));
        }
        let mut opened = BTreeMap::new();
        for (column, dims) in columns {
            opened.insert((*column).to_owned(), Vectors::open(&dir.inside(&format!("vectors-{column}"))?, of, *dims)?);
        }
        Ok(Self { text: Keywords::open(&dir.inside("text")?, of.made)?, columns: opened, dir, checked: AtomicBool::new(false), _lock: lock })
    }

    pub fn text(&self) -> &Keywords {
        &self.text
    }

    pub fn column(&self, name: &str) -> io::Result<&Vectors> {
        self.columns.get(name).ok_or_else(|| io::Error::new(ErrorKind::NotFound, format!("no embedding column {name:?}")))
    }

    pub fn put_text(&self, page: u32, text_lsn: u64, chunks: &[(u32, &str)]) -> io::Result<()> {
        self.text.put(page, text_lsn, chunks)
    }

    pub fn put_vectors(&self, column: &str, page: u32, text_lsn: u64, vectors: &[(u32, Origin, &[f32])]) -> io::Result<()> {
        self.column(column)?.put(page, text_lsn, vectors)
    }

    /// Puts what a page's new text needs, as far as it's known by what it was made from, and returns the numbers of those that still have to
    /// be made. Call it before every embedding: what it finds costs nothing.
    pub fn take_vectors(&self, column: &str, page: u32, text_lsn: u64, wanted: &[(u32, Origin)]) -> io::Result<Vec<u32>> {
        self.column(column)?.take(page, text_lsn, wanted)
    }

    /// The `count` best chunks for `query` among the pages in `within`, which the caller always has to name: an access rule that couldn't be
    /// read must never turn into "every page".
    pub fn search_text(&self, query: &str, within: &Pages, count: usize) -> io::Result<Found> {
        Ok(self.search_texts(&[query], within, count)?.remove(0))
    }

    /// The same for each of these queries. Those that share most of their words take little longer than one.
    pub fn search_texts<Q: AsRef<str>>(&self, queries: &[Q], within: &Pages, count: usize) -> io::Result<Vec<Found>> {
        let hits = self.text.search_each(queries, Some(within), count)?;
        let complete = self.checked.load(SeqCst) && self.text.whole();
        Ok(hits.into_iter().map(|hits| Found { hits, complete }).collect())
    }

    pub fn search_vectors(&self, column: &str, query: &[f32], within: &Pages, count: usize) -> io::Result<Found> {
        let column = self.column(column)?;
        let hits = column.search(query, Some(within), count)?;
        Ok(Found { hits, complete: self.checked.load(SeqCst) && column.whole() })
    }

    /// The caller has compared every page with the store and put, taken or purged what differed. The vectors of the store before go now.
    pub fn checked(&self) -> io::Result<()> {
        self.columns.values().try_for_each(Vectors::checked)?;
        self.checked.store(true, SeqCst);
        Ok(())
    }

    /// Reads every index file once, so that the system has them in memory. Searches after a start are slow until it does. Takes as long as
    /// the disk needs, and holds up nothing: call it in the background after `open`.
    pub fn read_ahead(&self) -> io::Result<()> {
        self.text.read_ahead()?;
        self.columns.values().try_for_each(Vectors::read_ahead)
    }

    /// Returns once everything put before the call is on disk.
    pub fn flush(&self) -> io::Result<()> {
        self.text.flush()?;
        self.columns.values().try_for_each(Vectors::flush)
    }

    /// Returns once no index file in use holds a word or a vector of these pages or facts. If it fails or is cut short, call it again. After a rebuild
    /// the vectors of the store before are still there, until `checked`.
    pub fn purge(&self, numbers: &[u32]) -> io::Result<()> {
        self.text.purge(numbers)?;
        self.columns.values().try_for_each(|c| c.purge(numbers))
    }

    /// Bytes handed to the disk since `open`.
    pub fn written(&self) -> u64 {
        self.dir.written()
    }
}

/// Refuses a put that would leave something no purge can find: one without a version, or with two items under one number.
fn check_put(page: u32, text_lsn: u64, mut numbers: impl Iterator<Item = u32>) -> io::Result<()> {
    let mut seen = HashSet::new();
    if text_lsn > 0 && numbers.all(|n| seen.insert(n)) {
        return Ok(());
    }
    Err(io::Error::new(ErrorKind::InvalidInput, format!("page {page}: text_lsn is 0, or two items have the same number")))
}
