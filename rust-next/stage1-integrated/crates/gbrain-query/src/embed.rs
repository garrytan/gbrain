//! Passages without an embedding. The engine calls no model: whoever has one asks here what is missing, and brings back what the model made of it.

use crate::brain::Brain;
use crate::lookup::never_embedded;
use gbrain_records::rows::{Chunk, Page};
use gbrain_records::store::{Error, Result};
use gbrain_search::Origin;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::sync::{MutexGuard, PoisonError, TryLockError};

/// A passage as it is after one save. A later one of the page has another `text_lsn`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Which {
    pub page: u32,
    pub text_lsn: u64,
    pub number: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Passage {
    pub which: Which,
    /// Its source and name, for a message to the owner.
    pub page: String,
    pub title: String,
    /// What the passage is, such as `truth`, or `fenced_code` in a copy.
    pub kind: String,
    pub text: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Made {
    pub which: Which,
    pub vector: Vec<f32>,
}

/// How much is missing: every passage of a page that lacks any, so rather too much than too little.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Left {
    pub passages: usize,
    pub bytes: usize,
}

/// Held by the one who has embeddings made, so that nobody pays for the same passage twice.
pub type Turn<'a> = MutexGuard<'a, ()>;

impl Brain {
    fn column_there(&self, column: &str) -> Result<()> {
        if self.columns().contains_key(column) {
            return Ok(());
        }
        let there: Vec<&str> = self.columns().keys().map(String::as_str).collect();
        Err(Error::Refused(format!("no_such_column: this brain has no embeddings called {column}. It was made with: {}", there.join(", "))))
    }

    /// Pages that may lack an embedding, with their passages. Deleted ones get theirs when they are restored.
    fn without(&self, column: &str, mut see: impl FnMut(u32, Page, Vec<Chunk>) -> Result<bool>) -> Result<()> {
        let (text, vectors) = (self.indexes.text(), self.indexes.column(column)?);
        let pages = text.pages();
        let now = self.records.now()?;
        for page in &pages - &self.lookup.words_only(&pages) {
            let Some((lsn, count)) = text.version(page).filter(|(_, count)| *count > 1) else { continue };
            if vectors.version(page) == Some((lsn, count - 1)) {
                continue;
            }
            let row = now.page(page.into())?.filter(|p| p.text_lsn == lsn && p.deleted_at.is_none() && !p.words_purged && !never_embedded(p));
            if let Some(row) = row
                && !see(page, row, now.chunks(page.into())?)?
            {
                break;
            }
        }
        Ok(())
    }

    /// What there is to do for the whole column.
    pub fn left(&self, column: &str) -> Result<Left> {
        self.column_there(column)?;
        let mut left = Left::default();
        self.without(column, |_, _, chunks| {
            left.passages += chunks.len();
            left.bytes += chunks.iter().map(|c| c.text.len()).sum::<usize>();
            Ok(true)
        })?;
        Ok(left)
    }

    /// The first `most` passages without an embedding, but for those in `skip`. None if it's somebody else's turn. Whoever has the turn keeps it
    /// until he is told that nothing is left, and a save after that starts a turn of its own.
    pub fn unembedded<'a>(&'a self, column: &str, most: usize, skip: &HashSet<Which>, turn: &mut Option<Turn<'a>>) -> Result<Option<Vec<Passage>>> {
        self.column_there(column)?;
        let _one = self.saving.lock().unwrap_or_else(PoisonError::into_inner);
        if turn.is_none() {
            *turn = match self.embedding.try_lock() {
                Ok(mine) => Some(mine),
                Err(TryLockError::Poisoned(mine)) => Some(mine.into_inner()),
                Err(TryLockError::WouldBlock) => return Ok(None),
            };
        }
        let mut found = Vec::new();
        self.without(column, |page, row, chunks| {
            let made_from: Vec<_> = (0..).zip(chunks.iter().map(|c| Origin::of(column, &c.text))).collect();
            for number in self.indexes.take_vectors(column, page, row.text_lsn, &made_from)? {
                let which = Which { page, text_lsn: row.text_lsn, number };
                if found.len() < most && !skip.contains(&which) {
                    found.push(Passage { which, page: format!("{}/{}", row.source, row.slug), title: row.title.clone(), kind: chunks[number as usize].source.clone(), text: chunks[number as usize].text.clone() });
                }
            }
            Ok(found.len() < most)
        })?;
        if found.is_empty() {
            *turn = None;
        }
        Ok(Some(found))
    }

    /// Takes in what a model made, and says how many of them still had their passage. An edit or a purge may have been quicker.
    pub fn embedded(&self, column: &str, made: &[Made]) -> Result<usize> {
        self.column_there(column)?;
        let _one = self.saving.lock().unwrap_or_else(PoisonError::into_inner);
        let now = self.records.now()?;
        let mut pages: BTreeMap<(u32, u64), Vec<&Made>> = BTreeMap::new();
        for one in made {
            pages.entry((one.which.page, one.which.text_lsn)).or_default().push(one);
        }
        let mut taken = 0;
        for ((page, text_lsn), made) in pages {
            if now.page(page.into())?.is_none_or(|p| p.text_lsn != text_lsn || p.words_purged || never_embedded(&p)) {
                continue;
            }
            let chunks = now.chunks(page.into())?;
            let vectors: Vec<(u32, Origin, &[f32])> = made
                .iter()
                .filter_map(|m| Some((m.which.number, Origin::of(column, &chunks.get(m.which.number as usize)?.text), m.vector.as_slice())))
                .collect();
            self.indexes.put_vectors(column, page, text_lsn, &vectors)?;
            taken += vectors.len();
        }
        self.unflushed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(taken)
    }
}
