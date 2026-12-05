//! Pending keyword postings (store format 13): a write keeps one record per document it changed
//! instead of rewriting that document's postings, and later writes move the pending records into
//! the postings.
//!
//! Why: the postings are keyed by text (`R kind len(2) term doc`), so one page write used to put or
//! delete a few hundred keys spread over the whole record file, and the copy-on-write tree then
//! rewrote one leaf per key before its one disk sync. A pending record is keyed by document
//! (`R 0x07 page_id chunk_index`, `R 0x08 page_id`), so a write puts a few neighbouring keys.
//!
//! Records:
//!
//! - `R 0x07 page_id chunk_index` and `R 0x08 page_id`: the document's whole posting set as the
//!   last write left it, as `kind(1) len(2) term vlen(2) value` entries. Only a write that adds
//!   terms or changes positions stages one: a write that removes a term the stored postings hold
//!   writes the postings at once, so a purge leaves no removed text in a live record. While it
//!   exists, every reader takes the pending set and ignores the document's postings, whatever
//!   they hold. The pre-fold below writes them ahead of time without listing them in the forward
//!   record, so (from store format 20) a document's posting keys are the terms its forward record
//!   lists plus some of its pending terms. Whatever replaces or drops a pending record first
//!   deletes the pre-folded keys of the terms that neither its forward record nor its new postings
//!   hold ([`clear_prefolded`]).
//! - `R 0x09`: how many pending records exist (an `add_i64` counter, so concurrent writers that
//!   stage different documents never conflict on it).
//!
//! The effective postings of a document are its pending set when it has one, else its postings,
//! so every reader returns what it returned when each write rewrote the postings at once: the
//! readers here ([`Overlay`]) remove a pending document from the posting lists and add its pending
//! entries. A write's flush stages each document it touched ([`stage`]). What moves the pending
//! records into the postings depends on the store:
//!
//! - One writer (`redb_kv`), a write of its own or a statement of an explicit transaction: the
//!   write then runs one budgeted pre-fold step (`prefold.rs`), which puts the next slice of every
//!   pending document's posting keys in key order and retires the documents whose keys are all
//!   present. No write folds everything. While [`SW_PENDING_LIMIT`] records are pending, a
//!   document with no pending record writes its postings at once instead.
//! - Concurrent writers (`occ_kv`): when the counter reaches [`FOLD_AT`] the write folds every
//!   pending record ([`fold_all`]). A store that one writer left with up to `SW_PENDING_LIMIT`
//!   records pending is drained down to [`FOLD_AT`] by the open, in short slices
//!   (`drain.rs`), so its first write folds no more than a store with concurrent writers always
//!   does.
//!
//! A rebuild of a document (`index_build.rs`) clears its pre-folded keys, writes its postings
//! directly and drops its pending record.

use std::collections::BTreeMap;

use super::index::{
    Doc, Posting, doc_of, folded_postings, folded_terms, posting_key, replace_postings,
};
use crate::error::{Result, STORE_CORRUPT, StoreError};
use crate::keys::{self, KW_CHUNK_PENDING, KW_CHUNK_POSTING, KW_PAGE_PENDING};
use crate::kv::{KvRead, KvWrite, read_i64, scan_prefix};

/// The pending count at which a write on a store with concurrent writers folds every pending
/// record.
pub(crate) const FOLD_AT: i64 = 64;

/// The most pending records a store with one writer keeps: at this count a document with no
/// pending record writes its postings at once.
pub(crate) const SW_PENDING_LIMIT: i64 = 512;

/// The most postings a document stages; a larger document writes its postings at once, so every
/// read decodes at most `SW_PENDING_LIMIT` x this many pending postings.
pub(crate) const STAGE_MAX_POSTINGS: usize = 512;

/// The most bytes a store with one writer stages for one document (its encoded pending record);
/// a larger document writes its postings at once, so the pre-fold's decode cache (`prefold.rs`)
/// holds at most `SW_PENDING_LIMIT` records of this size, about 16 MiB of record bytes.
pub(crate) const STAGE_MAX_BYTES: usize = 32 * 1024;

#[cfg(test)]
thread_local! {
    /// Tests set the fold threshold (1: every write folds, as before format 13). While it is set
    /// every write folds at that count, as a store with concurrent writers does, whatever the
    /// store: no pre-fold and no pending limit.
    pub(crate) static FOLD_AT_OVERRIDE: std::cell::Cell<Option<i64>> =
        const { std::cell::Cell::new(None) };
    /// How many times [`resume_cursor_before`] scanned the pending records, for tests.
    pub(crate) static RESUME_SCANS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Whether a test set the fold threshold ([`FOLD_AT_OVERRIDE`]).
pub(crate) fn fold_at_overridden() -> bool {
    #[cfg(test)]
    return FOLD_AT_OVERRIDE.with(|f| f.get()).is_some();
    #[cfg(not(test))]
    false
}

fn fold_at() -> i64 {
    #[cfg(test)]
    if let Some(n) = FOLD_AT_OVERRIDE.with(|f| f.get()) {
        return n;
    }
    FOLD_AT
}

pub(crate) fn encode(postings: &[Posting]) -> Vec<u8> {
    let mut out = Vec::new();
    for p in postings {
        out.push(p.kind);
        out.extend_from_slice(&(p.term.len() as u16).to_be_bytes());
        out.extend_from_slice(&p.term);
        out.extend_from_slice(&(p.value.len() as u16).to_be_bytes());
        out.extend_from_slice(&p.value);
    }
    out
}

fn take<'a>(bytes: &'a [u8], at: &mut usize, n: usize) -> Result<&'a [u8]> {
    let end = at
        .checked_add(n)
        .filter(|e| *e <= bytes.len())
        .ok_or_else(|| StoreError::new(STORE_CORRUPT, "bad pending keyword record"))?;
    let s = &bytes[*at..end];
    *at = end;
    Ok(s)
}

fn take_u16(bytes: &[u8], at: &mut usize) -> Result<usize> {
    let b = take(bytes, at, 2)?;
    Ok(usize::from(u16::from_be_bytes([b[0], b[1]])))
}

pub(crate) fn decode(bytes: &[u8]) -> Result<Vec<Posting>> {
    let mut out = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        let kind = take(bytes, &mut at, 1)?[0];
        let len = take_u16(bytes, &mut at)?;
        let term = take(bytes, &mut at, len)?.to_vec();
        let vlen = take_u16(bytes, &mut at)?;
        let value = take(bytes, &mut at, vlen)?.to_vec();
        out.push(Posting { kind, term, value });
    }
    Ok(out)
}

/// Makes `new` the effective postings of the document: writes its pending record unless the
/// effective postings already are `new`. A document that loses a term its stored postings hold
/// (an edit, a purge, a delete) has its postings written at once instead and its pending record
/// dropped, so a purge leaves none of the removed text in a live record. With a `limit`, a
/// document that has no pending record while `limit` records are pending, or whose pending
/// record would be over `STAGE_MAX_BYTES`, writes its postings at once too.
///
/// Returns the posting key of the pre-fold's cursor record when the document's next postings
/// drop its term and the record was deleted ([`forget_cursor_of`]). The write's flush puts the
/// record back once, after every touched document is staged ([`resume_cursor_before`]), so a
/// write that drops many pending documents scans the pending records once, not once per
/// document.
pub(super) fn stage(
    w: &mut dyn KvWrite,
    forward: &[u8],
    pending: &[u8],
    doc: &[u8],
    new: Vec<Posting>,
    limit: Option<i64>,
) -> Result<Option<Vec<u8>>> {
    // A document that loses a term (an edit, a purge, a delete) has its postings written at once,
    // so no removed text stays in a live record until the next fold; so has a document with more
    // than `STAGE_MAX_POSTINGS` postings, which bounds what a read decodes, and, with a `limit`, a
    // document whose pending record would be over `STAGE_MAX_BYTES`, which bounds what the
    // pre-fold caches (its forward record, never longer, then costs a step at most 10 units).
    // Only additions and changed positions of a document that size are staged.
    let folded = folded_terms(&*w, forward)?;
    let kept: std::collections::BTreeSet<(u8, &[u8])> =
        new.iter().map(|p| (p.kind, &p.term[..])).collect();
    let encoded = encode(&new);
    if new.is_empty()
        || new.len() > STAGE_MAX_POSTINGS
        || (limit.is_some() && encoded.len() > STAGE_MAX_BYTES)
        || folded.iter().any(|(k, t)| !kept.contains(&(*k, &t[..])))
    {
        let dropped = forget_cursor_of(w, doc, &kept)?;
        clear_prefolded(w, &folded, pending, doc, &kept)?;
        replace_postings(w, forward, doc, new)?;
        drop_pending(w, pending)?;
        return Ok(dropped);
    }
    match w.get(pending)? {
        Some(bytes) => {
            if decode(&bytes)? != new {
                let dropped = forget_cursor_of(w, doc, &kept)?;
                clear_prefolded(w, &folded, pending, doc, &kept)?;
                w.put(pending, &encoded)?;
                return Ok(dropped);
            }
        }
        None => {
            if folded_postings(&*w, forward, doc)? != new {
                if let Some(limit) = limit
                    && w.counter_below(&keys::keyword_pending_count(), limit)?
                        .is_some()
                {
                    replace_postings(w, forward, doc, new)?;
                    return Ok(None);
                }
                w.put(pending, &encoded)?;
                w.add_i64(&keys::keyword_pending_count(), 1)?;
            }
        }
    }
    Ok(None)
}

/// Deletes the pre-fold's cursor record (`prefold.rs`) when it holds a posting key of `doc` whose
/// term the document's next postings (`kept`) drop, so a document that loses a term keeps none
/// of it in that record either, and returns the deleted key for [`resume_cursor_before`]. An
/// edit that keeps the cursor's term (added words, moved words) keeps the record, so repeated
/// edits of one document never send the walk back to its start.
fn forget_cursor_of(
    w: &mut dyn KvWrite,
    doc: &[u8],
    kept: &std::collections::BTreeSet<(u8, &[u8])>,
) -> Result<Option<Vec<u8>>> {
    let key = keys::keyword_prefold_cursor();
    let Some(at) = w.get(&key)? else {
        return Ok(None);
    };
    let ours = match (super::index::record_doc(&at), super::index::doc_of(doc)) {
        (Some((chunk, of)), Some(this)) => chunk == (doc.len() == 12) && of == this,
        _ => false,
    };
    // A posting key: tag, kind, a two-byte term length, the term, the document.
    let term = at.get(2..4).and_then(|len| {
        let len = usize::from(u16::from_be_bytes([len[0], len[1]]));
        Some((at[1], at.get(4..4 + len)?))
    });
    if ours && !term.is_some_and(|t| kept.contains(&t)) {
        w.delete(&key)?;
        return Ok(Some(at));
    }
    Ok(None)
}

/// After a write's documents are staged, when one of them made [`forget_cursor_of`] delete the
/// cursor record at `dropped`, puts the record back at the largest posting key a pending record
/// holds that sorts before `dropped`, so the next step starts at the first live entry after the
/// dropped one, as it would have. The new key is a pending document's live text, never a dropped
/// term. With no such key the record stays deleted, and the next step starts at the first entry,
/// which is that same entry. One scan of the pending records: the flush calls it once per write.
pub(super) fn resume_cursor_before(w: &mut dyn KvWrite, dropped: Option<Vec<u8>>) -> Result<()> {
    let Some(dropped) = dropped else {
        return Ok(());
    };
    #[cfg(test)]
    RESUME_SCANS.with(|n| n.set(n.get() + 1));
    let mut best: Option<Vec<u8>> = None;
    let mut failed = None;
    let mut key = Vec::new();
    for kind in [KW_CHUNK_PENDING, KW_PAGE_PENDING] {
        scan_prefix(&*w, &[keys::TRIGRAM, kind], false, &mut |k, v| {
            // A pending key: tag, kind, the document.
            let doc = &k[2..];
            let mut at = 0;
            while at < v.len() {
                let posting = (|| {
                    let kind = take(v, &mut at, 1)?[0];
                    let len = take_u16(v, &mut at)?;
                    let term = take(v, &mut at, len)?;
                    let vlen = take_u16(v, &mut at)?;
                    take(v, &mut at, vlen)?;
                    Ok::<_, StoreError>((kind, term))
                })();
                let (kind, term) = match posting {
                    Ok(p) => p,
                    Err(e) => {
                        failed = Some(e);
                        return false;
                    }
                };
                key.clear();
                key.extend_from_slice(&[keys::TRIGRAM, kind]);
                key.extend_from_slice(&(term.len() as u16).to_be_bytes());
                key.extend_from_slice(term);
                key.extend_from_slice(doc);
                if key < dropped && best.as_ref().is_none_or(|b| key > *b) {
                    best = Some(key.clone());
                }
            }
            true
        })?;
        if let Some(e) = failed.take() {
            return Err(e);
        }
    }
    match best {
        Some(at) => w.put(&keys::keyword_prefold_cursor(), &at),
        None => Ok(()),
    }
}

/// Deletes the posting keys the pre-fold wrote for the document's pending terms (`prefold.rs`)
/// that neither its forward record (`folded`) nor its next postings (`kept`) hold, so no key of a
/// dropped term outlives the pending record. Run before the pending record is replaced or dropped.
pub(super) fn clear_prefolded(
    w: &mut dyn KvWrite,
    folded: &std::collections::BTreeSet<(u8, Vec<u8>)>,
    pending: &[u8],
    doc: &[u8],
    kept: &std::collections::BTreeSet<(u8, &[u8])>,
) -> Result<()> {
    let Some(bytes) = w.get(pending)? else {
        return Ok(());
    };
    for p in decode(&bytes)? {
        if kept.contains(&(p.kind, &p.term[..])) || folded.contains(&(p.kind, p.term.clone())) {
            continue;
        }
        let key = posting_key(p.kind, &p.term, doc);
        if w.get(&key)?.is_some() {
            w.delete(&key)?;
        }
    }
    Ok(())
}

/// Drops the document's pending record, if any (its postings were just written directly). The
/// last pending record takes the count with it, so a brain with nothing pending keeps no count
/// record (`counter_below` re-checks at commit under concurrent writers).
pub(super) fn drop_pending(w: &mut dyn KvWrite, pending: &[u8]) -> Result<()> {
    if w.get(pending)?.is_some() {
        w.delete(pending)?;
        let count = keys::keyword_pending_count();
        if w.counter_below(&count, 2)?.is_none() {
            w.delete(&count)?;
        } else {
            w.add_i64(&count, -1)?;
        }
    }
    Ok(())
}

/// Folds every pending record when the counter has reached the threshold (a store with
/// concurrent writers; see the module docs).
pub(super) fn maybe_fold(w: &mut dyn KvWrite) -> Result<()> {
    if w.counter_below(&keys::keyword_pending_count(), fold_at())?
        .is_some()
    {
        fold_all(w)?;
    }
    Ok(())
}

/// The forward record key and the posting key suffix of the document whose pending record key is
/// `key`.
pub(super) fn doc_keys(key: &[u8]) -> Result<(Vec<u8>, Vec<u8>)> {
    let suffix = key.get(2..).unwrap_or_default();
    let forward_kind = match (key.get(1).copied(), suffix.len()) {
        (Some(KW_CHUNK_PENDING), 12) => keys::KW_CHUNK_FORWARD,
        (Some(KW_PAGE_PENDING), 8) => keys::KW_PAGE_FORWARD,
        _ => {
            return Err(StoreError::new(
                STORE_CORRUPT,
                "bad pending keyword record key",
            ));
        }
    };
    let mut forward = vec![keys::TRIGRAM, forward_kind];
    forward.extend_from_slice(suffix);
    Ok((forward, suffix.to_vec()))
}

/// Writes every pending set into the postings and forward records, and deletes the pending
/// records, the count and the pre-fold's cursor (`prefold.rs`).
pub(crate) fn fold_all(w: &mut dyn KvWrite) -> Result<()> {
    let mut staged: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
    for kind in [KW_CHUNK_PENDING, KW_PAGE_PENDING] {
        scan_prefix(&*w, &[keys::TRIGRAM, kind], false, &mut |k, v| {
            staged.push((k.to_vec(), v.to_vec()));
            true
        })?;
    }
    // A cursor can outlive the last pending record (a step that retired it); a fold leaves none.
    let cursor = keys::keyword_prefold_cursor();
    if staged.is_empty() {
        if w.get(&cursor)?.is_some() {
            w.delete(&cursor)?;
        }
        return Ok(());
    }
    for (key, value) in staged {
        let (forward, doc) = doc_keys(&key)?;
        replace_postings(w, &forward, &doc, decode(&value)?)?;
        w.delete(&key)?;
    }
    // The scan above read every pending record, so a concurrent write that stages one conflicts
    // with this fold: nothing is pending once it commits, and the count goes with the records.
    w.delete(&cursor)?;
    w.delete(&keys::keyword_pending_count())
}

/// The pending sets of one document family, by document, for readers.
pub(crate) struct Overlay {
    docs: BTreeMap<Doc, Vec<Posting>>,
}

impl Overlay {
    /// The pending sets of chunks (`chunks`) or of pages.
    pub(crate) fn read(read: &dyn KvRead, chunks: bool) -> Result<Self> {
        let kind = if chunks {
            KW_CHUNK_PENDING
        } else {
            KW_PAGE_PENDING
        };
        let mut raw: Vec<(Doc, Vec<u8>)> = Vec::new();
        scan_prefix(read, &[keys::TRIGRAM, kind], false, &mut |k, v| {
            if let Some(doc) = doc_of(&k[2..]) {
                raw.push((doc, v.to_vec()));
            }
            true
        })?;
        let mut docs = BTreeMap::new();
        for (doc, bytes) in raw {
            // Sorted by kind and term, so a term lookup is a binary search, not a scan.
            let mut postings = decode(&bytes)?;
            postings.sort_by(|a, b| (a.kind, &a.term).cmp(&(b.kind, &b.term)));
            docs.insert(doc, postings);
        }
        Ok(Overlay { docs })
    }

    /// The overlay for the posting kind `kind` (`KW_CHUNK_POSTING`: chunks; else pages).
    pub(crate) fn for_kind(read: &dyn KvRead, kind: u8) -> Result<Self> {
        Self::read(read, kind == KW_CHUNK_POSTING)
    }

    /// Whether `doc` has a pending set (its stored postings are stale).
    pub(crate) fn holds(&self, doc: Doc) -> bool {
        self.docs.contains_key(&doc)
    }

    /// The pending documents with a `kind` entry for `term`, ascending, with the entry's value.
    pub(crate) fn entries<'a>(
        &'a self,
        kind: u8,
        term: &'a [u8],
    ) -> impl Iterator<Item = (Doc, &'a [u8])> + 'a {
        self.docs.iter().filter_map(move |(doc, postings)| {
            postings
                .binary_search_by(|p| (p.kind, &p.term[..]).cmp(&(kind, term)))
                .ok()
                .map(|at| (*doc, postings[at].value.as_slice()))
        })
    }

    /// The pending documents, ascending.
    pub(crate) fn docs(&self) -> Vec<Doc> {
        self.docs.keys().copied().collect()
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.docs.is_empty()
    }

    pub(crate) fn len(&self) -> usize {
        self.docs.len()
    }

    /// The pending set of `doc`, if any, sorted by kind and term.
    pub(crate) fn get(&self, doc: Doc) -> Option<&[Posting]> {
        self.docs.get(&doc).map(Vec::as_slice)
    }
}

/// The pending count as stored.
pub(crate) fn pending_count(read: &dyn KvRead) -> Result<i64> {
    read_i64(read, &keys::keyword_pending_count())
}

#[cfg(test)]
mod tests;
