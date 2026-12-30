//! The store and its search indexes, kept together: every save reaches both. The engine that will own this isn't there yet. Until it is,
//! embeddings live only in the index, and a crash can lose those of the last saves. Search then says that it isn't complete.

use crate::lookup::{Entry, Lookup, never_embedded};
use crate::recall::{Facts, Item};
use crate::records::{Now, Records, put_back};
use crate::{Search, TITLE};
use gbrain_records::LOGS;
use gbrain_records::access::Caller;
use gbrain_records::beside::{NAME as NOT_IN_GIT, RESTORED_AS};
use gbrain_records::rows::{Change, Chunk, Page};
use gbrain_records::store::{Error, Result};
use gbrain_save::commands::{Key, answer};
use gbrain_save::host::Host;
use gbrain_search::{Indexes, Origin};
use gbrain_sources::Place;
use gbrain_steps::name_key;
use serde_json::{Value, json};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::fs::Permissions;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::sync::{Mutex, PoisonError};

pub(crate) const COLUMNS: &str = "search-columns.json";
/// Where the files of its pages are. Only a brain that follows Git has it.
pub(crate) const SOURCES: &str = "sources.json";
pub(crate) const RECORDS: &str = "records.redb";
/// A start that has much to index writes it down each time it has read this much. The words take several times as much memory until then.
const TEXT_AT_ONCE: usize = 8 << 20;

/// An embedding column's name and its number of dimensions.
pub type Columns = BTreeMap<String, usize>;
/// The embeddings of a page's chunks, by column: chunk number and vector.
pub type Embeddings = BTreeMap<String, Vec<(u32, Vec<f32>)>>;

const NAMED_MOST: usize = 20;

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Count {
    pub saved: usize,
    pub indexed: usize,
    pub waiting: usize,
}
impl Count {
    fn add(&mut self, saved: usize, indexed: usize) {
        self.saved += saved;
        self.indexed += indexed;
        self.waiting += saved - indexed;
    }
}

fn is_none(count: &usize) -> bool {
    *count == 0
}

/// What a purge by name erased.
#[derive(Debug, PartialEq, Serialize)]
pub struct Purged {
    pub purged: String,
    /// Pages the brain had made from its words. They are deleted, and nothing brings them back, but their own text is still in the store until
    /// they are purged too.
    pub deleted_for_good: Vec<String>,
    /// Deleted pages that had the same name before. They are still there. Another purge of the name erases them.
    #[serde(skip_serializing_if = "is_none")]
    pub deleted_before: usize,
    /// How many deleted pages of that name it erased, if none was live. Until then they could be restored.
    #[serde(skip_serializing_if = "is_none")]
    pub were_deleted: usize,
}

/// What is saved, and what of it the indexes lack.
#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Waiting {
    pub pages: Count,
    /// By column. One for each passage saved.
    pub vectors: BTreeMap<String, Count>,
    /// Pages that lack anything, and the names of the first.
    pub unfinished: usize,
    pub first: Vec<String>,
    /// Every index file could be read.
    pub files_read: bool,
}

pub struct Brain {
    pub records: Records,
    pub indexes: Indexes,
    pub(crate) lookup: Lookup,
    pub(crate) facts: Facts,
    columns: Columns,
    pub(crate) saving: Mutex<()>,
    pub(crate) embedding: Mutex<()>,
    /// It's a copy of another brain.
    pub(crate) is_copy: bool,
    /// Saves since the last flush.
    pub unflushed: AtomicU64,
}

/// What the keyword index gets of a page: its title, and each chunk with the title before it. A long page often names what it is about only there.
pub fn indexed<'a>(title: &str, chunks: impl IntoIterator<Item = &'a str>) -> Vec<(u32, String)> {
    let with_title = (0..).zip(chunks).map(|(n, text)| (n, format!("{title}\n{text}")));
    with_title.chain([(TITLE, title.to_owned())]).collect()
}

/// Writes one of the brain's own lists, whole or not at all.
pub(crate) fn keep(dir: &Path, name: &str, what: &[u8]) -> std::io::Result<()> {
    let part = dir.join(format!("{name}.new"));
    std::fs::write(&part, what)?;
    std::fs::File::open(&part)?.sync_all()?;
    std::fs::rename(&part, dir.join(name))?;
    std::fs::File::open(dir)?.sync_all()
}

/// One of the brain's own lists.
pub(crate) fn listed<T: serde::de::DeserializeOwned>(name: &str, kept: &[u8]) -> Result<T> {
    serde_json::from_slice(kept).map_err(|e| {
        Error::Refused(format!("list_unreadable: {name} in the brain's folder is damaged, or a newer version of GBrain wrote it: {e}. Nothing was changed"))
    })
}

/// Puts every page and fact into the lookups, and says which text each page has.
fn read(records: &Records, lookup: &Lookup, facts: &Facts) -> Result<Vec<(u32, u64)>> {
    let now = records.now()?;
    now.from_facts(Item::new)?.into_iter().for_each(|some| facts.fill(some));
    let mut versions = Vec::new();
    // Nothing brings one back whose words came from a page that was purged.
    for some in now.from_pages(|p| (!p.words_purged).then(|| (p.text_lsn, Entry::new(p))))? {
        lookup.fill(some.into_iter().filter_map(|(page, it)| {
            let (text_lsn, entry) = it?;
            versions.push((page, text_lsn));
            Some((page, entry))
        }));
    }
    Ok(versions)
}

impl Brain {
    /// Starts a new brain, in a folder only its owner can open. An index has to be opened with all of its columns, so a brain
    /// keeps the ones it is started with.
    pub fn create(dir: &Path, columns: &Columns) -> Result<Self> {
        Self::make(dir, columns, None, None)
    }

    /// The same, for a brain whose pages are the files in these repositories.
    pub fn following(dir: &Path, columns: &Columns, places: &[Place]) -> Result<Self> {
        Self::make(dir, columns, Some(places), None)
    }

    /// The brain that this backup is of, from the same repositories, which may lie elsewhere now. Its embeddings are only in its `search` folder: if that
    /// was put here first, they are used, and otherwise they have to be made again.
    pub fn restored(dir: &Path, columns: &Columns, places: &[Place], backup: &Path) -> Result<Self> {
        Self::make(dir, columns, Some(places), Some(backup))
    }

    /// Writes all that the repositories don't have into one file: private pages, saves that wait for Git, who is in, and what was purged.
    pub fn back_up(&self, to: &Path) -> Result<()> {
        if self.is_copy {
            return Err(Error::Refused("copy_not_backed_up: this brain is a copy of another one, and such a file would leave out rows that only came with the copy. Nothing was written. Stop the engine and back up the whole folder".into()));
        }
        self.records.engine().copy_beside(to)
    }

    fn make(dir: &Path, columns: &Columns, places: Option<&[Place]>, backup: Option<&Path>) -> Result<Self> {
        if dir.join(COLUMNS).exists() || dir.join(RECORDS).exists() {
            return Err(Error::Refused(
                format!("brain_exists: there is a brain in this folder. If {COLUMNS} is missing, put it back as it was"),
            ));
        }
        // What is undone below is only what is written here.
        if let Some(name) = [SOURCES, NOT_IN_GIT, RESTORED_AS, LOGS[0], LOGS[1]].iter().find(|f| backup.is_some() && dir.join(f).exists()) {
            return Err(Error::Refused(format!("a_brain_is_there: {name} is in this folder. Restore into an empty one")));
        }
        std::fs::create_dir_all(dir)?;
        std::fs::set_permissions(dir, Permissions::from_mode(0o700))?;
        let keep = |name: &str, what: Vec<u8>| keep(dir, name, &what);
        if let Some(places) = places {
            keep(SOURCES, serde_json::to_vec_pretty(places)?)?;
        }
        if let Some(backup) = backup {
            put_back(backup, dir).inspect_err(|_| {
                let _ = std::fs::remove_file(dir.join(SOURCES));
            })?;
        }
        // Last, because with this there is a brain.
        keep(COLUMNS, serde_json::to_vec(columns)?)?;
        Self::open(dir).inspect_err(|_| {
            // Nothing is made yet if a repository isn't as the list says.
            if !dir.join(RECORDS).exists() {
                let restored = backup.map_or(&[][..], |_| &[NOT_IN_GIT, RESTORED_AS, LOGS[0], LOGS[1]]);
                for f in [COLUMNS, SOURCES].iter().chain(restored) {
                    let _ = std::fs::remove_file(dir.join(f));
                }
            }
        })
    }

    pub fn open(dir: &Path) -> Result<Self> {
        Self::open_as(dir, true)
    }
    /// It neither follows its repositories nor commits to them.
    pub(crate) fn open_still(dir: &Path) -> Result<Self> {
        Self::open_as(dir, false)
    }
    fn open_as(dir: &Path, follows: bool) -> Result<Self> {
        crate::copy::is_ready(dir)?;
        let columns: Columns = match std::fs::read(dir.join(COLUMNS)) {
            Ok(kept) => listed(COLUMNS, &kept)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && dir.join(RECORDS).exists() => {
                return Err(Error::Refused(format!(
                    "no_column_list: there is a brain in this folder, but {COLUMNS}, which names its embeddings, is missing. Put it back as it was"
                )));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Err(Error::Refused(
                    "no_brain: there is no brain in this folder".into(),
                ));
            }
            Err(e) => return Err(e.into()),
        };
        let mut places: Option<Vec<Place>> = match std::fs::read(dir.join(SOURCES)) {
            Ok(kept) => Some(listed(SOURCES, &kept)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        // A copy's files are in its own folder, wherever somebody moves that. A checkout that was there before has its whole path.
        let is_copy = dir.join(crate::copy::COPY_OF).exists();
        if is_copy {
            for p in places.iter_mut().flatten() {
                p.root = dir.join(&p.root);
            }
        }
        let records = Records::open(dir, places.as_deref(), follows, is_copy)?;
        let named: Vec<(&str, usize)> = columns
            .iter()
            .map(|(name, dims)| (name.as_str(), *dims))
            .collect();
        let (lookup, facts) = (Lookup::default(), Facts::default());
        let (indexes, versions) = std::thread::scope(|s| {
            let indexes = s.spawn(|| Indexes::open(&dir.join("search"), records.of(), &named));
            let versions = read(&records, &lookup, &facts);
            (indexes.join().expect("opening the indexes"), versions)
        });
        let indexes = indexes.map_err(|e| match e.kind() {
            std::io::ErrorKind::ResourceBusy => Error::Refused(format!("brain_in_use: {e}")),
            _ => e.into(),
        })?;
        let brain = Self {
            records,
            indexes,
            lookup,
            facts,
            columns,
            saving: Mutex::default(),
            embedding: Mutex::default(),
            is_copy,
            unflushed: AtomicU64::new(0),
        };
        brain.compare(&versions?)?;
        brain.records.go();
        Ok(brain)
    }

    /// Puts what the indexes lack, and removes what the store no longer has. `versions` is from `read`.
    fn compare(&self, versions: &[(u32, u64)]) -> Result<()> {
        let now = self.records.now()?;
        let mut gone = self.indexes.text().pages();
        let mut from_before = Vec::new();
        for name in self.columns.keys() {
            let column = self.indexes.column(name)?;
            gone |= column.pages();
            from_before.extend(column.has_old().then_some(name));
        }
        let mut behind = Vec::new();
        for &(page, text_lsn) in versions {
            gone.remove(page);
            let is_behind = self
                .indexes
                .text()
                .version(page)
                .is_none_or(|(lsn, _)| lsn != text_lsn);
            // A crash can have left the words on the disk without the vectors.
            if is_behind || !from_before.is_empty() {
                behind.push((page, is_behind));
            }
        }
        let mut held = 0;
        for (page, is_behind) in behind {
            let Some(row) = now.page(page.into())? else { continue };
            let chunks = now.chunks(u64::from(page))?;
            if is_behind {
                self.put_text(page, &row, &chunks)?;
            }
            // They cost money, and a store that was made again has other numbers for the same pages.
            for name in self.columns.keys().filter(|n| is_behind || from_before.contains(n)) {
                let made_from: Vec<_> = (0..).zip(chunks.iter().map(|c| Origin::of(name, &c.text))).collect();
                self.indexes.take_vectors(name, page, row.text_lsn, &made_from)?;
            }
            held += chunks.iter().map(|c| c.text.len()).sum::<usize>();
            if held >= TEXT_AT_ONCE {
                self.indexes.flush()?;
                held = 0;
            }
        }
        self.indexes.purge(&gone.into_iter().collect::<Vec<_>>())?;
        self.indexes.flush()?;
        self.indexes.checked()?;
        Ok(())
    }

    pub fn columns(&self) -> &Columns {
        &self.columns
    }

    /// Takes in every page that was changed since the last time, whoever did it.
    pub fn index_changed(&self) -> Result<()> {
        let _one = self.saving.lock().unwrap_or_else(PoisonError::into_inner);
        self.index()
    }
    fn index(&self) -> Result<()> {
        self.index_facts()?;
        let list = || self.records.store().changed.lock().unwrap_or_else(PoisonError::into_inner);
        let changed = std::mem::take(&mut *list());
        if changed.is_empty() {
            return Ok(());
        }
        self.unflushed.fetch_add(changed.len(), SeqCst);
        let done = || {
            let now = self.records.now()?;
            let mut gone = Vec::new();
            for page in &changed {
                if let Some(row) = now.page(page.into())?.filter(|p| !p.words_purged) {
                    self.put(&now, page, &row)?;
                } else {
                    self.lookup.forget(page);
                    gone.push(page);
                }
            }
            Ok(self.indexes.purge(&gone)?)
        };
        // Again the next time.
        done().inspect_err(|_| *list() |= &changed)
    }

    fn index_facts(&self) -> Result<()> {
        let list = || self.records.store().changed_facts.lock().unwrap_or_else(PoisonError::into_inner);
        let changed = std::mem::take(&mut *list());
        if changed.is_empty() {
            return Ok(());
        }
        let done = || {
            let now = self.records.now()?;
            for id in &changed {
                match now.fact(id.into())? {
                    Some(fact) => self.facts.put(id, &fact),
                    None => self.facts.forget(id),
                }
            }
            Ok(())
        };
        done().inspect_err(|_| *list() |= &changed)
    }

    /// Its names, and its text if the index has another one. What stayed the same keeps its embedding.
    fn put(&self, now: &Now, page: u32, row: &Page) -> Result<()> {
        self.lookup.put(page, row);
        if self.indexes.text().version(page).is_some_and(|(lsn, _)| lsn == row.text_lsn) {
            return Ok(());
        }
        let chunks = now.chunks(page.into())?;
        self.put_text(page, row, &chunks)?;
        for name in self.columns.keys() {
            let made_from: Vec<_> = (0..).zip(chunks.iter().map(|c| Origin::of(name, &c.text))).collect();
            self.indexes.take_vectors(name, page, row.text_lsn, &made_from)?;
        }
        Ok(())
    }

    fn put_text(&self, page: u32, row: &Page, chunks: &[Chunk]) -> Result<()> {
        let text = indexed(&row.title, chunks.iter().map(|c| c.text.as_str()));
        let text: Vec<_> = text.iter().map(|(n, t)| (*n, t.as_str())).collect();
        Ok(self.indexes.put_text(page, row.text_lsn, &text)?)
    }

    pub fn save(&self, change: &Change, embeddings: &Embeddings) -> Result<Value> {
        let _one = self.saving.lock().unwrap_or_else(PoisonError::into_inner);
        self.save_alone(change, embeddings)
    }

    fn save_alone(&self, change: &Change, embeddings: &Embeddings) -> Result<Value> {
        let asked = change.plain();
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
        let no_page = matches!(change, Change::PurgePage { page } if self.records.now()?.page(*page)?.is_none());
        let done = self.records.save(change)?;
        self.unflushed.fetch_add(1, SeqCst);
        self.index()?;
        if let Some(page) = done["page"].as_u64()
            && let Change::PutPage { chunks, .. } = asked
        {
            let row = self.records.now()?.page(page)?;
            let row = row.ok_or_else(|| Error::Storage("a saved page is gone".into()))?;
            for (name, vectors) in embeddings {
                let vectors: Vec<(u32, Origin, &[f32])> = vectors
                    .iter()
                    .map(|(n, v)| (*n, Origin::of(name, &chunks[*n as usize].text), v.as_slice()))
                    .collect();
                self.indexes
                    .put_vectors(name, page as u32, row.text_lsn, &vectors)?;
            }
        }
        // Whoever purges must not believe that text is gone when nothing was.
        if no_page {
            return Err(Error::Refused("no_page: there is no page with this number, so nothing was erased".into()));
        }
        if matches!(change, Change::PurgeFact { .. }) && done["facts"] == 0 {
            return Err(Error::Refused("no_fact: no fact of this source about this subject has exactly these words, so nothing was erased. Purge it with the words it was saved with. A fact with the words given here is refused from now on".into()));
        }
        Ok(done)
    }

    /// Erases the page of this name, or if there is none, every deleted one that had it.
    pub fn purge(&self, source: &str, slug: &str) -> Result<Purged> {
        // So that no page gets this name, or loses it, before it is purged.
        let _one = self.saving.lock().unwrap_or_else(PoisonError::into_inner);
        let now = self.records.now()?;
        let (mut live, mut deleted) = (Vec::new(), Vec::new());
        now.each_page(|page, row| {
            if row.source == source && row.slug == slug {
                if row.deleted_at.is_some() { &mut deleted } else { &mut live }.push(page);
            }
            Ok(())
        })?;
        // The end of a purge waits for every read that began before it.
        drop(now);
        let mut were_deleted = 0;
        if live.is_empty() {
            live = std::mem::take(&mut deleted);
            were_deleted = live.len();
        }
        if live.is_empty() {
            return Err(Error::Refused(format!("no_page: there is no page {source}/{slug}")));
        }
        let mut deleted_for_good = Vec::new();
        for page in live {
            let done = self.save_alone(&Change::PurgePage { page: page.into() }, &Embeddings::new())?;
            for made in done["deleted"].as_array().into_iter().flatten().filter_map(Value::as_u64) {
                deleted_for_good.extend(self.records.now()?.page(made)?.map(|p| format!("{}/{}", p.source, p.slug)));
            }
        }
        Ok(Purged { purged: format!("{source}/{slug}"), deleted_for_good, deleted_before: deleted.len(), were_deleted })
    }

    /// For the host only: how many pages and passages are saved, without the deleted ones, and which pages a search can't find yet, or not by their embeddings. Reads the
    /// whole brain, and changes nothing. A save is in both indexes before it returns, so a page waits only if something went wrong, or if it was
    /// saved without its embeddings.
    pub fn waiting(&self) -> Result<Waiting> {
        let _one = self.saving.lock().unwrap_or_else(PoisonError::into_inner);
        self.count()
    }

    fn count(&self) -> Result<Waiting> {
        let now = self.records.now()?;
        let mut found = Waiting { files_read: self.indexes.text().whole(), ..Waiting::default() };
        let mut columns = Vec::new();
        for name in self.columns.keys() {
            let column = self.indexes.column(name)?;
            found.files_read &= column.whole();
            columns.push((name, column, Count::default()));
        }
        now.each_page(|page, row| {
            if row.deleted_at.is_some() {
                return Ok(());
            }
            let has = |version: Option<(u64, usize)>| version.filter(|(lsn, _)| *lsn == row.text_lsn).map(|(_, n)| n);
            let mut whole = has(self.indexes.text().version(page)).is_some();
            found.pages.add(1, usize::from(whole));
            let wanted = if never_embedded(&row) { 0 } else { now.chunks(page.into())?.len() };
            for (_, column, count) in &mut columns {
                let there = has(column.version(page)).unwrap_or(0).min(wanted);
                count.add(wanted, there);
                whole &= there == wanted;
            }
            if !whole {
                found.unfinished += 1;
                if found.first.len() < NAMED_MOST {
                    found.first.push(format!("{}/{}", row.source, row.slug));
                }
            }
            Ok(())
        })?;
        found.vectors = columns.into_iter().map(|(name, _, count)| (name.clone(), count)).collect();
        Ok(found)
    }

    /// Puts every saved page into the indexes, and both on disk. Refuses, and names the pages, if anything is still missing then: an embedding that
    /// wasn't saved with its page can't be made here.
    pub fn finish(&self) -> Result<Waiting> {
        let _one = self.saving.lock().unwrap_or_else(PoisonError::into_inner);
        self.compare(&read(&self.records, &self.lookup, &self.facts)?)?;
        self.flush()?;
        let left = self.count()?;
        if left.unfinished == 0 && !left.files_read {
            return Err(Error::Refused("index_file_unread: an index file couldn't be read. Every page is in the indexes again, so stop the engine and run this once more".into()));
        }
        if left.unfinished > 0 {
            let file = if left.files_read { "" } else { ", and an index file can't be read" };
            return Err(Error::Refused(format!(
                "not_finished: {} pages are not whole in the indexes{file}. Load them again with their embeddings. The first are: {}",
                left.unfinished,
                left.first.join(", ")
            )));
        }
        Ok(left)
    }

    /// Everything saved so far is on disk in the indexes too.
    pub fn flush(&self) -> Result<()> {
        let saves = self.unflushed.swap(0, SeqCst);
        let done = self.indexes.flush().map_err(Error::from).and_then(|()| self.records.checkpoint());
        if done.is_err() {
            self.unflushed.fetch_add(saves, SeqCst);
        }
        done
    }

    /// For the host only: the numbers count every page.
    pub fn status(&self) -> Result<Value> {
        let mut columns = serde_json::Map::new();
        for name in self.columns.keys() {
            let c = self.indexes.column(name)?;
            columns.insert(
                name.clone(),
                json!({ "pages": c.pages().len(), "vectors": c.len() }),
            );
        }
        let text = self.indexes.text();
        let mut sources = serde_json::Map::new();
        if let Records::Followed(brain) = &self.records {
            for name in brain.sources() {
                let now = brain.now(&name)?;
                let how = json!({ "pushes": now.pushes, "not_pushed_because": now.push, "trouble": now.trouble, "saves_that_wait_for_a_person": now.waits, "held_saves": brain.held(&name).len(), "hooks_not_run": now.skipped_hooks });
                sources.insert(name, how);
            }
        }
        Ok(
            json!({ "pages_indexed": text.pages().len(), "chunks_indexed": text.len(), "columns": columns, "sources": sources }),
        )
    }

    /// How many embeddings its search has.
    pub fn embeddings(&self) -> usize {
        self.columns.keys().filter_map(|name| Some(self.indexes.column(name).ok()?.len())).sum()
    }

    /// A caller that nobody named, such as the owner's own agent over stdio. It reads what isn't private, in the sources that are open to every
    /// member. The store reads nothing for a caller without a name or a list of sources, and never opens it one that is for the owner only.
    pub fn unnamed(&self) -> Caller {
        let mut sources = self.lookup.sources();
        let access = self.records.store().newest().access.clone();
        for s in &access.sources {
            // One that has no page yet is there too, so that something can be saved in it.
            if access.is_everybodys(&s.id) { sources.insert(s.id.clone()) } else { sources.remove(&s.id) };
        }
        Caller { sources: Some(sources), ..Caller::default() }
    }

    /// Refuses a limit to a source that isn't there, in the same words as one to a source that he may not read.
    pub fn check_only(&self, caller: &Caller, only: &BTreeSet<String>) -> Result<()> {
        let access = self.records.store().newest().access.clone();
        // Somebody who isn't in the brain hears that instead.
        let Some(rights) = access.rights(caller) else { return Ok(()) };
        let mut there = self.lookup.sources();
        there.extend(access.sources.iter().map(|s| s.id.clone()));
        if let Records::Followed(brain) = &self.records {
            there.extend(brain.sources());
        }
        match only.iter().find(|s| !there.contains(*s) || access.is_archived(s) || !access.reads(&rights, s)) {
            None => Ok(()),
            Some(source) => Err(Error::Refused(format!("unknown_source: There is no source {source} that you can read."))),
        }
    }

    /// Answers a command with which somebody reads or saves a page or a fact. What it has saved is found from then on.
    pub fn command(&self, caller: Caller, key: Key, name: &str, params: &Value) -> Result<Value> {
        let Records::Followed(brain) = &self.records else {
            if self.is_copy {
                return Ok(json!({ "refused": {
                    "code": "engine_capability_missing",
                    "message": "This copy was made by an older release and has no files of its pages, so it can only be searched. Nothing was opened or changed.",
                    "suggestion": "Make a new copy in an empty folder: gbrain engine copy --to <folder>",
                } }));
            }
            return Err(Error::Refused("no_sources: this brain has no repositories, so its pages can't be read or saved by name".into()));
        };
        let named = |name: &str, caller: &Caller| {
            let readable = brain.engine().store.newest().readable(caller);
            self.lookup.named(&name_key(name), &readable).iter().map(u64::from).collect()
        };
        let said = answer(Host { brain, named: &named }, caller, key, name, params);
        // It's confirmed, and the next try comes within a second.
        if let Err(e) = self.index_changed() {
            eprintln!("{}", json!({ "not_indexed_yet": e.to_string() }));
        }
        Ok(said)
    }

    pub fn search(&self) -> Search<'_> {
        Search { lookup: Some(&self.lookup), ..Search::new(self.records.store(), &self.indexes) }
    }
}
