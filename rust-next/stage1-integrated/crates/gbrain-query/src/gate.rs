//! The one way from a question to the brain, and back out. Every stage of a query reads through a `Gate`, and nothing it led to may leave
//! before `unchanged` has said yes.
//!
//! - **Before ranking:** `within` is the set of pages the caller may read. Only those are ranked, counted or looked up.
//! - **While reading:** a page is given only if the gate's snapshot and the newest state both allow it.
//! - **Before anything leaves:** `unchanged` asks everything again, at a new snapshot. If a page in `within` was closed or purged, or
//!   anything that was read says something else now, the whole answer is void: ranks, counts and notices rest on it too, not only results.
//!
//! The rule itself is `gbrain_records::access`. This file decides nothing about who may read what.

use gbrain_records::access::Caller;
use gbrain_records::rows::{Body, Page};
use gbrain_records::store::{Part, Replaced, Result, Snapshot, Store, Way};
use gbrain_search::Pages;
use std::cell::RefCell;
use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::sync::Arc;

pub struct Gate<'a> {
    store: &'a Store,
    snapshot: Snapshot<'a>,
    caller: &'a Caller,
    within: Arc<Pages>,
    given: RefCell<Given>,
}

/// A page, and the save that last changed its text.
pub type Shown = (u32, u64);

/// What this gate has given out.
#[derive(Default)]
struct Given {
    /// The save each page's text is from. None if the caller was told that there is no such page.
    pages: HashMap<u32, Option<u64>>,
    replaced: Vec<(u32, usize, Part<Replaced>)>,
    superseded: Vec<(u32, bool)>,
}

fn is_superseded(at: &Snapshot, caller: &Caller, page: u32) -> Result<bool> {
    Ok(!at.read_links(caller, u64::from(page), Way::To, &["supersedes"], 1)?.items.is_empty())
}

/// Whether this caller is somebody the brain knows, and not disabled.
pub fn knows(store: &Store, caller: &Caller) -> bool {
    store.newest().access.rights(caller).is_some()
}

impl<'a> Gate<'a> {
    pub fn new(store: &'a Store, caller: &'a Caller) -> Result<Self> {
        Self::at(store, store.snapshot()?, caller)
    }

    /// Reads from a snapshot taken earlier. What was closed or purged since stays closed.
    pub fn at(store: &'a Store, snapshot: Snapshot<'a>, caller: &'a Caller) -> Result<Self> {
        let within = store.newest().readable(caller);
        Ok(Self {
            store,
            snapshot,
            caller,
            within,
            given: RefCell::default(),
        })
    }

    /// The pages this caller may read. Nothing outside them may be ranked, counted, or change a score.
    pub fn within(&self) -> &Pages {
        &self.within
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

    fn note(&self, page: u32) -> Result<()> {
        if let Entry::Vacant(new) = self.given.borrow_mut().pages.entry(page) {
            new.insert(self.snapshot.text_saved_at(self.caller, u64::from(page))?);
        }
        Ok(())
    }

    /// `None` if there is no such page or the caller may not read it. The two look the same.
    pub fn page(&self, page: u32) -> Result<Option<Page>> {
        self.note(page)?;
        self.snapshot.read_page(self.caller, u64::from(page))
    }

    pub fn body(&self, page: u32) -> Result<Option<Body>> {
        self.note(page)?;
        self.snapshot.read_body(self.caller, u64::from(page))
    }

    /// One of the page's passages, by number.
    pub fn passage(&self, page: u32, number: u32) -> Result<Option<String>> {
        self.note(page)?;
        Ok(self.snapshot.read_chunk(self.caller, u64::from(page), u64::from(number))?.map(|c| c.text))
    }

    /// Facts of a page that another one replaced.
    pub fn replaced(&self, page: u32, max: usize) -> Result<Part<Replaced>> {
        let found = self.snapshot.read_replaced(self.caller, u64::from(page), max)?;
        self.given.borrow_mut().replaced.push((page, max, found.clone()));
        Ok(found)
    }

    /// Whether a page that the caller may read says that it `supersedes` this one.
    pub fn superseded(&self, page: u32) -> Result<bool> {
        let found = is_superseded(&self.snapshot, self.caller, page)?;
        self.given.borrow_mut().superseded.push((page, found));
        Ok(found)
    }

    /// The last look before anything leaves. The last save it took in, or None if the question has to be asked again.
    pub fn unchanged(&self) -> Result<Option<u64>> {
        let now = self.store.snapshot()?;
        let given = self.given.borrow();
        // Without a save since, everything reads as it did.
        let since = now.applied != self.snapshot.applied;
        for (page, saved) in given.pages.iter().filter(|_| since) {
            if now.text_saved_at(self.caller, u64::from(*page))? != *saved {
                return Ok(None);
            }
        }
        for (page, max, found) in given.replaced.iter().filter(|_| since) {
            if now.read_replaced(self.caller, u64::from(*page), *max)? != *found {
                return Ok(None);
            }
        }
        for (page, found) in given.superseded.iter().filter(|_| since) {
            if is_superseded(&now, self.caller, *page)? != *found {
                return Ok(None);
            }
        }
        let still = self.within.is_subset(&self.store.newest().readable(self.caller));
        Ok(still.then_some(now.applied))
    }
}
