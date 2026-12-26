//! The host's side of the store: opening it, saving, and going through every page to keep the indexes whole. Nothing here asks who may read, so
//! nothing it returns may go to a caller. What a caller may see comes through `gate.rs`. No other file here calls the store.

use gbrain_records::engine::Engine;
use gbrain_records::rows::{Body, Change, Chunk, Page};
use gbrain_records::store::{Error, Result, Snapshot, Store};
use serde_json::Value;
use std::path::Path;

const CACHE_BYTES: usize = 256 << 20;

pub struct Records(pub Engine);

impl Records {
    pub fn open(dir: &Path) -> Result<Self> {
        Engine::open(dir, CACHE_BYTES).map(Self).map_err(|e| match e {
            Error::Refused(why) if why == "another process has this brain open" => {
                Error::Refused(format!("brain_in_use: {why}"))
            }
            e => e,
        })
    }

    pub fn store(&self) -> &Store {
        &self.0.store
    }

    /// Whose the indexes beside it are.
    pub fn of(&self) -> gbrain_search::Of {
        let (brain, made) = (self.store().id(), self.store().made());
        gbrain_search::Of { brain, made }
    }

    /// The save is on disk when this returns.
    pub fn save(&self, change: &Change) -> Result<Value> {
        self.0.commit(change, None)
    }

    pub fn checkpoint(&self) -> Result<()> {
        self.0.checkpoint().map(drop)
    }

    /// Everything as it is now, for reads that belong together.
    pub fn now(&self) -> Result<Now<'_>> {
        self.0.store.snapshot().map(Now)
    }
}

pub struct Now<'a>(Snapshot<'a>);

impl Now<'_> {
    pub fn page(&self, page: u64) -> Result<Option<Page>> {
        self.0.unchecked().get(page, 0)
    }

    pub fn chunks(&self, page: u64) -> Result<Vec<Chunk>> {
        Ok(self.0.unchecked().children(page)?.into_iter().map(|c| c.1).collect())
    }

    pub fn body(&self, page: u64) -> Result<Body> {
        Ok(self.0.unchecked().get(page, 0)?.unwrap_or_default())
    }

    /// Every page, the deleted ones too.
    pub fn each_page(&self, mut see: impl FnMut(u32, Page) -> Result<()>) -> Result<()> {
        self.0.unchecked().scan::<Page>((0, 0), None, |page, _, row| {
            see(page as u32, row)?;
            Ok(true)
        })
    }
}
