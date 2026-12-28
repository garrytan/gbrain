//! Pages and facts as another database has them, with their numbers there. Nothing here asks whether they may be saved: they were. It only works in a
//! store that `Store::rebuild` began, and `Writer::copied` ends it.

use crate::rows::{
    Body, Chunk, Fact, Link, Loading, Page, Row, Settings, Take, TimelineEntry, Version,
};
use crate::store::{Reader, Result, STORE, Snapshot, Tables, Writer, refuse};
use std::collections::BTreeMap;

/// A page and all that it owns. The numbers are those of the other database.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Whole {
    pub page: Page,
    pub body: Body,
    pub chunks: Vec<Chunk>,
    pub versions: Vec<(u64, Version)>,
    pub links: Vec<(u64, Link)>,
    pub entries: Vec<(u64, TimelineEntry)>,
    pub takes: Vec<(u64, Take)>,
}

/// What a copied row says about the change it came with. There is only one.
pub const COPIED_AT: u64 = 1;

impl Writer<'_> {
    fn is_loading(&self) -> Result<()> {
        if self.r.get::<Loading>(STORE, 0)?.is_none() {
            return refuse("a_brain_is_there: only one that was begun is loaded");
        }
        Ok(())
    }
    fn load_rows<R: Row>(&mut self, page: u64, rows: &[(u64, R)]) -> Result<()> {
        for (id, row) in rows {
            if *id > self.counter("row")? {
                self.count("row", *id)?;
            }
            self.put(page, *id, row)?;
        }
        Ok(())
    }
    /// Links and entries go by the numbers they have, and those pages can come later.
    pub fn load_page(&mut self, id: u64, w: &Whole) -> Result<()> {
        self.is_loading()?;
        if id == 0 || id >= u64::from(u32::MAX) {
            return refuse(format!("number_too_high: page {id}"));
        }
        self.number_for(id)?;
        // Git doesn't have it.
        self.saving = true;
        self.put(id, 0, &w.body)?;
        self.put_chunks(id, &w.chunks)?;
        let page = Page {
            updated_lsn: COPIED_AT,
            text_lsn: COPIED_AT,
            versions: w.versions.len() as u64,
            ..w.page.clone()
        };
        self.save_page(id, None, &page)?;
        self.load_rows(id, &w.versions)?;
        self.load_rows(id, &w.links)?;
        for (n, l) in &w.links {
            self.link_is_there(id, *n, l, &page.source)?;
        }
        self.load_rows(id, &w.entries)?;
        for (n, e) in w.entries.iter().filter(|e| e.1.event_page != 0) {
            self.made_from_row::<TimelineEntry>(id, *n, e.event_page)?;
        }
        self.load_rows(id, &w.takes)
    }
    /// After all pages. Whether somebody would be refused it today doesn't matter: it's there, and withdrawals come after it.
    pub fn load_fact(&mut self, id: u64, f: &Fact) -> Result<()> {
        self.is_loading()?;
        self.number_for(id)?;
        self.fact_is_there(
            id,
            Fact {
                updated_lsn: COPIED_AT,
                ..f.clone()
            },
        )
    }
    /// Everything is in. Unlike `whole`, it changes no fact and no mark: the other database has settled those.
    pub fn copied(&mut self) -> Result<()> {
        self.is_loading()?;
        self.drop_row::<Loading>(STORE, 0).map(|_| ())
    }
}

impl<T: Tables> Reader<T> {
    /// As it was given to `load_page`, but for what the store writes itself.
    pub fn whole_page(&self, id: u64) -> Result<Option<Whole>> {
        let Some(page) = self.get::<Page>(id, 0)? else {
            return Ok(None);
        };
        let chunks = self.children(id)?.into_iter().map(|c| c.1).collect();
        Ok(Some(Whole {
            page: Page {
                updated_lsn: 0,
                text_lsn: 0,
                versions: 0,
                waits: 0,
                ..page
            },
            body: self.get(id, 0)?.unwrap_or_default(),
            chunks,
            versions: self.children(id)?,
            links: self.children(id)?,
            entries: self.children(id)?,
            takes: self.children(id)?,
        }))
    }
    /// How many rows of each kind are there, whoever owns them.
    pub fn counted(&self) -> Result<BTreeMap<&'static str, u64>> {
        fn all<R: Row, T: Tables>(r: &Reader<T>) -> Result<u64> {
            let mut n = 0;
            r.scan::<R>((0, 0), None, |_, _, _| {
                n += 1;
                Ok(true)
            })?;
            Ok(n)
        }
        Ok(BTreeMap::from([
            ("pages", all::<Page, T>(self)?),
            ("chunks", all::<Chunk, T>(self)?),
            ("versions", all::<Version, T>(self)?),
            ("links", all::<Link, T>(self)?),
            ("entries", all::<TimelineEntry, T>(self)?),
            ("takes", all::<Take, T>(self)?),
            ("facts", all::<Fact, T>(self)?),
            ("settings", all::<Settings, T>(self)?),
        ]))
    }
}

impl Snapshot<'_> {
    /// The highest number a page or fact has. Pages come before facts, and both in the order of their numbers, so a load goes on after it.
    pub fn numbered_to(&self) -> Result<u64> {
        self.counter("number")
    }
}
