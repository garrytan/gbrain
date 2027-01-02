//! The host's side of the store: opening it, saving, and going through every page to keep the indexes whole. Nothing here asks who may read, so
//! nothing it returns may go to a caller. What a caller may see comes through `gate.rs`. Beside it, only `copy.rs` calls the store.

use gbrain_records::engine::{Engine, Options};
use gbrain_records::rebuild::Rebuild;
use gbrain_records::rows::{Body, Change, Chunk, Fact, Page, Unread, Version};
use gbrain_records::store::{Error, Result, Snapshot, Store};
use gbrain_sources::Place;
use serde_json::Value;
use std::path::Path;
use std::sync::Arc;

const CACHE_BYTES: usize = 256 << 20;

pub enum Records {
    /// Its pages were loaded, and nothing in Git has them.
    Loaded(Engine),
    /// Its pages are the files of these repositories.
    Followed(gbrain_sources::Brain),
}

pub(crate) fn in_use(e: Error) -> Error {
    match e {
        Error::Refused(why) if why == "another process has this brain open" => {
            Error::Refused(format!("brain_in_use: {why}"))
        }
        e => e,
    }
}

pub(crate) fn options(follows: bool) -> Options {
    let pages = follows.then(|| Arc::new(gbrain_pages::Files) as Arc<dyn gbrain_records::files::Pages>);
    Options { cache_bytes: CACHE_BYTES, pages, ..Options::default() }
}

/// Puts a backup into a folder without a brain. Opening it with the repositories then makes the rest.
pub fn put_back(backup: &Path, dir: &Path) -> Result<()> {
    Rebuild::from_copy(backup, dir, &options(true))
}

impl Records {
    /// `follows`: whether it looks what others commit, and commits what waits, from `go` until it's closed. A copy isn't made again from its files alone:
    /// its older versions and the rows that no file says are only in its store.
    pub fn open(dir: &Path, places: Option<&[Place]>, follows: bool, is_copy: bool) -> Result<Self> {
        let engine = options(places.is_some());
        let whole = Engine::if_whole(dir, &engine).map_err(in_use)?;
        if is_copy {
            // `back` may have held the brain until now. Asked before the repositories are touched: they are the other brain's again.
            crate::copy::is_ready(dir)?;
        }
        if is_copy && whole.is_none() {
            return Err(Error::Refused(
                "copy_not_finished: this copy was stopped before its end. Run the copy again to go on".into(),
            ));
        }
        let open = match (places, whole) {
            (None, Some(whole)) => Ok(Self::Loaded(whole)),
            (None, None) => Engine::with(dir, &engine).map(Self::Loaded),
            (Some(places), whole) => {
                let mut all = gbrain_sources::Options { engine, ..Default::default() };
                all.every = all.every.filter(|_| follows);
                gbrain_sources::Brain::on(dir, whole, places, &all).map(Self::Followed)
            }
        };
        open.map_err(in_use)
    }

    /// Whoever opened it has read all that it needs. The repositories are looked at from now on.
    pub fn go(&self) {
        if let Self::Followed(brain) = self {
            brain.go();
        }
    }

    pub fn engine(&self) -> &Engine {
        match self {
            Self::Loaded(engine) => engine,
            Self::Followed(brain) => brain.engine(),
        }
    }

    pub fn store(&self) -> &Store {
        &self.engine().store
    }

    /// Whose the indexes beside it are.
    pub fn of(&self) -> gbrain_search::Of {
        let (brain, made) = (self.store().id(), self.store().made());
        gbrain_search::Of { brain, made }
    }

    /// The save is on disk when this returns.
    pub fn save(&self, change: &Change) -> Result<Value> {
        self.engine().commit(change, None)
    }

    pub fn checkpoint(&self) -> Result<()> {
        self.engine().checkpoint().map(drop)
    }

    /// Everything as it is now, for reads that belong together.
    pub fn now(&self) -> Result<Now<'_>> {
        self.store().snapshot().map(Now)
    }
}

pub struct Now<'a>(Snapshot<'a>);

impl Now<'_> {
    pub fn page(&self, page: u64) -> Result<Option<Page>> {
        self.0.unchecked().get(page, 0)
    }

    /// The pages that have or had this name, the deleted ones too.
    pub fn called(&self, source: &str, slug: &str) -> Result<Vec<(u32, Page)>> {
        let all = self.0.unchecked().called(source, slug)?.into_iter();
        all.filter_map(|(page, _)| self.page(page).map(|p| Some((page as u32, p?))).transpose()).collect()
    }

    pub fn chunks(&self, page: u64) -> Result<Vec<Chunk>> {
        Ok(self.0.unchecked().children(page)?.into_iter().map(|c| c.1).collect())
    }

    pub fn body(&self, page: u64) -> Result<Body> {
        Ok(self.0.unchecked().get(page, 0)?.unwrap_or_default())
    }

    pub fn fact(&self, fact: u64) -> Result<Option<Fact>> {
        self.0.unchecked().get(fact, 0)
    }

    pub fn versions(&self, page: u32) -> Result<Vec<Version>> {
        Ok(self.0.unchecked().children(page.into())?.into_iter().map(|v| v.1).collect())
    }

    /// Files of this source that should be pages and aren't, or not wholly.
    pub fn unread(&self, source: &str) -> Result<Vec<Unread>> {
        self.0.unchecked().unread(source)
    }

    /// What `of` makes of every fact, also of those that no longer hold. Many are read at once, so this is quick also in a big brain.
    pub fn from_facts<T: Send>(&self, of: impl Fn(&Fact) -> T + Sync) -> Result<Vec<Vec<(u32, T)>>> {
        self.0.unchecked().gather(|part: &mut Vec<_>, fact, row: Fact| {
            part.push((fact as u32, of(&row)));
            Ok(())
        })
    }

    /// The same for every page, the deleted ones too.
    pub fn from_pages<T: Send>(&self, of: impl Fn(&Page) -> T + Sync) -> Result<Vec<Vec<(u32, T)>>> {
        self.0.unchecked().gather(|part: &mut Vec<_>, page, row: Page| {
            part.push((page as u32, of(&row)));
            Ok(())
        })
    }

    /// Every page, the deleted ones too.
    pub fn each_page(&self, mut see: impl FnMut(u32, Page) -> Result<()>) -> Result<()> {
        self.0.unchecked().scan::<Page>((0, 0), None, |page, _, row| {
            see(page as u32, row)?;
            Ok(true)
        })
    }
}
