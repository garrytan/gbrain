//! The one way from a question to the brain, and back out. Every stage of a query reads through a `Gate` and hands its results to `deliver`.
//!
//! - **Before ranking:** `within` is the set of pages the caller may read. Only those are ranked, counted or looked up.
//! - **While reading:** a page is given only if the gate's snapshot and the newest state both allow it.
//! - **Before anything leaves:** `deliver` looks again, at a new snapshot. A page purged, closed or edited since then is dropped.
//!
//! The rule itself is `gbrain_records::access`. This file decides nothing about who may read what.

use gbrain_records::access::Caller;
use gbrain_records::rows::{Body, Chunk, Page};
use gbrain_records::store::{Result, Snapshot, Store};
use gbrain_search::Pages;
use std::collections::HashMap;
use std::sync::Arc;

pub struct Gate<'a> {
    store: &'a Store,
    snapshot: Snapshot<'a>,
    caller: &'a Caller,
    within: Arc<Pages>,
}

/// A page as a result shows it: its number and the save that last changed its text.
pub type Shown = (u32, u64);

pub struct Delivered<T> {
    pub rows: Vec<T>,
    /// Rows left out because a page they show was purged, closed or edited while the question was answered.
    pub dropped: usize,
    /// The last save the final look took in.
    pub checked_at: u64,
}

impl<'a> Gate<'a> {
    pub fn new(store: &'a Store, caller: &'a Caller) -> Result<Self> {
        Self::at(store, store.snapshot()?, caller)
    }

    /// Reads from a snapshot taken earlier. What was closed or purged since stays closed.
    pub fn at(store: &'a Store, snapshot: Snapshot<'a>, caller: &'a Caller) -> Result<Self> {
        let within = store.newest().readable(caller)?;
        Ok(Self {
            store,
            snapshot,
            caller,
            within,
        })
    }

    /// The pages this caller may read. Nothing outside them may be ranked, counted, or change a score.
    pub fn within(&self) -> &Pages {
        &self.within
    }

    /// The owner on the brain's own machine, who may see private blocks.
    pub fn local(&self) -> bool {
        self.caller.local
    }

    /// Live pages of these types, whoever may read them. Combine with `within` before use.
    pub(crate) fn of_kinds(&self, kinds: &[&str]) -> Pages {
        let newest = self.store.newest();
        kinds.iter().filter_map(|k| newest.by_kind.get(*k)).fold(Pages::new(), |all, p| all | p)
    }

    /// The last save this gate reads.
    pub fn read_at(&self) -> u64 {
        self.snapshot.applied
    }

    /// `None` if there is no such page or the caller may not read it. The two look the same.
    pub fn page(&self, page: u32) -> Result<Option<Page>> {
        self.snapshot.read_page(self.caller, u64::from(page))
    }

    pub fn body(&self, page: u32) -> Result<Option<Body>> {
        self.snapshot.read_body(self.caller, u64::from(page))
    }

    pub fn chunks(&self, page: u32) -> Result<Vec<Chunk>> {
        self.snapshot.read_chunks(self.caller, u64::from(page))
    }

    /// Which of these pages the caller may read now, all looked at in the same moment.
    pub fn still(&self, pages: &Pages) -> Result<Pages> {
        let now = self.store.newest();
        let Some(rights) = now.access.rights(self.caller) else {
            return Ok(Pages::new());
        };
        let mut out = Pages::new();
        for page in pages {
            if now.may_read(&rights, u64::from(page))? {
                out.insert(page);
            }
        }
        Ok(out)
    }

    /// The last look before anything leaves. `shows` names every page a row says something about: the page it cites, and any page it came
    /// through. A row goes only if the caller may read all of them now, and none has other text than the row shows.
    pub fn deliver<T>(
        &self,
        rows: Vec<T>,
        shows: impl Fn(&T) -> Vec<Shown>,
    ) -> Result<Delivered<T>> {
        let fresh = self.store.snapshot()?;
        let mut text: HashMap<u32, Option<u64>> = HashMap::new();
        for (page, _) in rows.iter().flat_map(&shows) {
            if let std::collections::hash_map::Entry::Vacant(e) = text.entry(page) {
                e.insert(
                    fresh
                        .read_page(self.caller, u64::from(page))?
                        .map(|p| p.text_lsn),
                );
            }
        }
        let readable = self.still(
            &text
                .iter()
                .filter(|(_, t)| t.is_some())
                .map(|(p, _)| *p)
                .collect(),
        )?;
        let before = rows.len();
        let rows: Vec<T> = rows
            .into_iter()
            .filter(|row| {
                shows(row)
                    .iter()
                    .all(|(page, lsn)| readable.contains(*page) && text[page] == Some(*lsn))
            })
            .collect();
        Ok(Delivered {
            dropped: before - rows.len(),
            rows,
            checked_at: fresh.applied,
        })
    }
}
