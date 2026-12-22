//! The store and its search indexes, kept together: every save reaches both. The engine that will own this isn't there yet. Until it is,
//! embeddings live only in the index, and a crash can lose those of the last saves. Search then says that it isn't complete.

use crate::lookup::Lookup;
use crate::{Search, TITLE};
use gbrain_records::engine::Engine;
use gbrain_records::rows::{Change, Chunk, Page};
use gbrain_records::store::{Error, Result};
use gbrain_search::Indexes;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Mutex, PoisonError};

const CACHE_BYTES: usize = 256 << 20;
const COLUMNS: &str = "search-columns.json";

/// An embedding column's name and its number of dimensions.
pub type Columns = BTreeMap<String, usize>;
/// The embeddings of a page's chunks, by column: chunk number and vector.
pub type Embeddings = BTreeMap<String, Vec<(u32, Vec<f32>)>>;

pub struct Brain {
    pub engine: Engine,
    pub indexes: Indexes,
    lookup: Lookup,
    columns: Columns,
    saving: Mutex<()>,
}

impl Brain {
    /// Starts a new brain. An index drops the columns it isn't told of, so a brain keeps the ones it is started with.
    pub fn create(dir: &Path, columns: &Columns) -> Result<Self> {
        let file = dir.join(COLUMNS);
        if file.exists() {
            return Err(Error::Refused(
                "brain_exists: there is a brain in this folder".into(),
            ));
        }
        std::fs::create_dir_all(dir)?;
        let part = dir.join(format!("{COLUMNS}.new"));
        std::fs::write(&part, serde_json::to_vec(columns)?)?;
        std::fs::File::open(&part)?.sync_all()?;
        std::fs::rename(&part, &file)?;
        Self::open(dir)
    }

    pub fn open(dir: &Path) -> Result<Self> {
        let columns: Columns = match std::fs::read(dir.join(COLUMNS)) {
            Ok(kept) => serde_json::from_slice(&kept)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Err(Error::Refused(
                    "no_brain: there is no brain in this folder".into(),
                ));
            }
            Err(e) => return Err(e.into()),
        };
        let engine = Engine::open(dir, CACHE_BYTES).map_err(|e| match e {
            Error::Refused(why) if why == "another process has this brain open" => {
                Error::Refused(format!("brain_in_use: {why}"))
            }
            e => e,
        })?;
        let named: Vec<(&str, usize)> = columns
            .iter()
            .map(|(name, dims)| (name.as_str(), *dims))
            .collect();
        let indexes = Indexes::open(&dir.join("search"), engine.store.id(), &named)?;
        let brain = Self {
            engine,
            indexes,
            lookup: Lookup::default(),
            columns,
            saving: Mutex::default(),
        };
        brain.compare()?;
        Ok(brain)
    }

    /// Fills the lookup, puts what the keyword index lacks, and removes what the store no longer has.
    fn compare(&self) -> Result<()> {
        let snapshot = self.engine.store.snapshot()?;
        let mut gone = self.indexes.text().pages();
        for name in self.columns.keys() {
            gone |= self.indexes.column(name)?.pages();
        }
        let mut behind = Vec::new();
        snapshot
            .unchecked()
            .scan::<Page>((0, 0), None, |page, _, row| {
                gone.remove(page as u32);
                self.lookup.put(page as u32, &row);
                if self
                    .indexes
                    .text()
                    .version(page as u32)
                    .is_none_or(|(lsn, _)| lsn != row.text_lsn)
                {
                    behind.push((page as u32, row));
                }
                Ok(true)
            })?;
        for (page, row) in behind {
            let chunks: Vec<Chunk> = snapshot
                .unchecked()
                .children(u64::from(page))?
                .into_iter()
                .map(|c| c.1)
                .collect();
            self.put_text(page, &row, &chunks);
        }
        self.indexes.purge(&gone.into_iter().collect::<Vec<_>>())?;
        self.indexes.flush()?;
        self.indexes.checked();
        Ok(())
    }

    pub fn columns(&self) -> &Columns {
        &self.columns
    }

    fn put_text(&self, page: u32, row: &Page, chunks: &[Chunk]) {
        let mut text: Vec<(u32, &str)> =
            (0..).zip(chunks.iter().map(|c| c.text.as_str())).collect();
        text.push((TITLE, &row.title));
        self.indexes.put_text(page, row.text_lsn, &text);
    }

    pub fn save(&self, change: &Change, embeddings: &Embeddings) -> Result<Value> {
        let _one = self.saving.lock().unwrap_or_else(PoisonError::into_inner);
        let asked = if let Change::By { change, .. } = change {
            change
        } else {
            change
        };
        for (name, vectors) in embeddings {
            let Change::PutPage { chunks, .. } = asked else {
                return Err(Error::Refused("embeddings_without_a_page".into()));
            };
            if vectors.iter().any(|(n, _)| *n as usize >= chunks.len()) {
                return Err(Error::Refused("embedding_without_a_chunk".into()));
            }
            self.indexes
                .column(name)
                .map_err(|_| Error::Refused(format!("no_such_column: {name}")))?;
        }
        let done = self.engine.commit(change, None)?;
        // Every change to a page's name or fields says which page it was.
        if let Some(page) = done["page"].as_u64()
            && let Some(row) = self.engine.store.snapshot()?.unchecked().get::<Page>(page, 0)?
        {
            self.lookup.put(page as u32, &row);
        }
        match asked {
            Change::PutPage { chunks, .. } => {
                let page = done["page"].as_u64().unwrap_or_default();
                let row = self
                    .engine
                    .store
                    .snapshot()?
                    .unchecked()
                    .get::<Page>(page, 0)?;
                let row = row.ok_or_else(|| Error::Storage("a saved page is gone".into()))?;
                self.put_text(page as u32, &row, chunks);
                for (name, vectors) in embeddings {
                    let vectors: Vec<(u32, &[f32])> =
                        vectors.iter().map(|(n, v)| (*n, v.as_slice())).collect();
                    self.indexes
                        .put_vectors(name, page as u32, row.text_lsn, &vectors)?;
                }
            }
            Change::PurgePage { page } => {
                self.lookup.forget(*page as u32);
                self.indexes.purge(&[*page as u32])?;
            }
            _ => {}
        }
        Ok(done)
    }

    /// Everything saved so far is on disk in the indexes too.
    pub fn flush(&self) -> Result<()> {
        self.indexes.flush()?;
        self.engine.checkpoint()?;
        Ok(())
    }

    /// For the host only: the numbers count every page.
    pub fn status(&self) -> Result<Value> {
        let mut columns = serde_json::Map::new();
        for name in self.columns.keys() {
            let c = self.indexes.column(name)?;
            columns.insert(
                name.clone(),
                serde_json::json!({ "pages": c.pages().len(), "vectors": c.len() }),
            );
        }
        let text = self.indexes.text();
        Ok(
            serde_json::json!({ "pages_indexed": text.pages().len(), "chunks_indexed": text.len(), "columns": columns }),
        )
    }

    pub fn search(&self) -> Search<'_> {
        Search { lookup: Some(&self.lookup), ..Search::new(&self.engine.store, &self.indexes) }
    }
}
