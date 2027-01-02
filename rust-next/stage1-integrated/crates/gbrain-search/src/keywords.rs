//! Keyword search (BM25+) over small files that are never changed.
//!
//! Puts gather in memory. A flush writes them as one new file, so an edit writes its own page and nothing else. Small files are joined when
//! enough of them have gathered, and a file is written again once a quarter of it is out of date. No file grows much past `SEGMENT_MOST`, so
//! neither a join nor a purge costs more as the store grows.
//!
//! A page's newest `text_lsn` decides which of its entries count. The order of the files never does.

use gbrain_contract::side_by_side;
use crate::files::{Dir, seal, u32_at, u64_at, unreadable, unseal};
use crate::segment::{self, BLOCK, Buffer, Counted, Input, Postings, Segment, Table};
use crate::{Hit, Pages, best_first, check_put, words};
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::io;
use std::ops::Range;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::{Relaxed, SeqCst}};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

const MAGIC: &[u8; 8] = b"GBLIST04";
const LIST: &str = "files";
pub const SEGMENT_MOST: u64 = 16 << 20;
/// This many files of about the same size are joined.
const JOIN: usize = 8;
const CACHE_BYTES: usize = 128 << 20;
/// Without a limit on pages, words in more chunks than this are weighed by every chunk that holds them, replaced ones included.
const RARE: u64 = 10_000;
/// A caller with a limit on pages gets weights from its own pages alone, so no score depends on a page it may not read. This many of them,
/// evenly spread, stand in for all.
const SAMPLE: u64 = 2048;
/// A word in fewer chunks of the sample than this is counted in full.
const SURE: u64 = 32;

/// Different words in a query. The time a search takes grows faster than their number, and a purge waits for searches.
const WORDS: usize = 128;

const K1: f64 = 1.2;
const B: f64 = 0.45;
const DELTA: f64 = 0.5;

fn worth(often: u32, length: u32, average: f64) -> f64 {
    let often = f64::from(often);
    often * (K1 + 1.0) / (often + K1 * (1.0 - B + B * (f64::from(length) / average))) + DELTA
}

const LEAF: usize = 1 << 12;

#[derive(Clone)]
struct Leaf {
    text_lsn: [u64; LEAF],
    /// Chunks in the upper 24 bits, words in the lower 40.
    size: [u64; LEAF],
}

/// The newest version of every page, and its size. A search works on the state it started with: a put that meets one copies what it changes.
#[derive(Clone, Default)]
struct Versions {
    leaves: Vec<Option<Arc<Leaf>>>,
    pages: u64,
    chunks: u64,
    words: u64,
}

impl Versions {
    /// The page's `text_lsn`, how many chunks it has, and how many words. Zeros if it isn't here.
    fn get(&self, page: u32) -> (u64, u64, u64) {
        let place = page as usize % LEAF;
        let leaf = self.leaves.get(page as usize / LEAF).and_then(|l| l.as_ref());
        leaf.map_or((0, 0, 0), |l| (l.text_lsn[place], l.size[place] >> 40, l.size[place] & ((1 << 40) - 1)))
    }

    fn set(&mut self, page: u32, text_lsn: u64, chunks: u64, words: u64) {
        let (at, place, old) = (page as usize / LEAF, page as usize % LEAF, self.get(page));
        self.leaves.resize(self.leaves.len().max(at + 1), None);
        let leaf = Arc::make_mut(self.leaves[at].get_or_insert_with(|| Arc::new(Leaf { text_lsn: [0; LEAF], size: [0; LEAF] })));
        (leaf.text_lsn[place], leaf.size[place]) = (text_lsn, chunks << 40 | words);
        self.pages = self.pages + u64::from(text_lsn > 0) - u64::from(old.0 > 0);
        self.chunks = self.chunks + chunks - old.1;
        self.words = self.words + words - old.2;
    }
}

/// Some of a caller's own pages.
struct Sample {
    pages: Pages,
    /// How many of the caller's pages each one stands for.
    each: f64,
    chunks: u64,
    words: u64,
    /// Their current chunks in each file.
    places: Vec<Vec<Range<u32>>>,
}

impl Sample {
    fn new(within: &Pages, current: &Versions, segments: &[Arc<Segment>]) -> Self {
        let step = within.len().div_ceil(SAMPLE).max(1);
        let pages: Pages = within.iter().step_by(step as usize).collect();
        let places = |s: &Arc<Segment>| {
            let in_file = &pages & &s.pages;
            let places = in_file.iter().map(|p| s.table.page.binary_search(&p).unwrap());
            places.filter(|p| current.get(s.table.page[*p]).0 == s.table.text_lsn[*p]).map(|p| s.table.chunks_of(p)).collect()
        };
        let (chunks, words) = pages.iter().map(|p| current.get(p)).fold((0, 0), |sum, (_, chunks, words)| (sum.0 + chunks, sum.1 + words));
        Self { each: within.len() as f64 / pages.len().max(1) as f64, chunks, words, places: segments.iter().map(places).collect(), pages }
    }

    /// How many of the sample's chunks in one file hold a word.
    fn holding(&self, segment: usize, list: &Postings) -> u64 {
        if list.count == 0 || self.places[segment].is_empty() {
            return 0;
        }
        let (mut cursor, mut holding) = (Cursor::new(list), 0);
        for range in &self.places[segment] {
            cursor.seek(range.start);
            while range.contains(&cursor.chunk) {
                holding += 1;
                cursor.seek(cursor.chunk + 1);
            }
        }
        holding
    }
}

/// Recently used postings, by file and word.
#[derive(Default)]
struct Cache {
    shards: [Mutex<Shard>; 16],
}

#[derive(Default)]
struct Shard {
    kept: HashMap<(u64, u64), (Arc<Postings>, bool)>,
    bytes: usize,
}

impl Cache {
    fn get(&self, segment: &Segment, hash: u64) -> io::Result<Arc<Postings>> {
        let shard = &self.shards[(hash ^ segment.id) as usize % 16];
        if let Some((found, used)) = shard.lock().unwrap().kept.get_mut(&(segment.id, hash)) {
            *used = true;
            return Ok(found.clone());
        }
        let read = Arc::new(segment.postings(hash)?);
        let mut s = shard.lock().unwrap();
        if s.kept.insert((segment.id, hash), (read.clone(), false)).is_none() {
            s.bytes += read.size();
        }
        // What wasn't used since the last round goes first, then every other entry.
        let mut other = false;
        for round in 0..2 {
            if s.bytes > CACHE_BYTES / 16 {
                s.kept.retain(|_, (_, used)| {
                    other = !other;
                    std::mem::take(used) || round == 1 && other
                });
                s.bytes = s.kept.values().map(|(p, _)| p.size()).sum();
            }
        }
        Ok(read)
    }

    fn forget(&self, ids: &HashSet<u64>) {
        for shard in &self.shards {
            let mut s = shard.lock().unwrap();
            s.kept.retain(|(id, _), _| !ids.contains(id));
            s.bytes = s.kept.values().map(|(p, _)| p.size()).sum();
        }
    }
}

/// What a search reads: the files, then the buffers not yet written. Puts go to the last buffer.
#[derive(Clone)]
struct Parts {
    segments: Vec<Arc<Segment>>,
    buffers: Vec<Arc<RwLock<Buffer>>>,
}

pub struct Keywords {
    dir: Dir,
    store: u128,
    most: u64,
    parts: RwLock<Arc<Parts>>,
    current: RwLock<Arc<Versions>>,
    cache: Cache,
    writer: Mutex<()>,
    /// Held by the one flush or purge that may run at a time.
    upkeep: Mutex<Upkeep>,
    /// Set when it is unknown which list of files the disk holds.
    unsure: AtomicBool,
    damage: AtomicBool,
}

#[derive(Default)]
struct Upkeep {
    last_id: u64,
    /// Files no longer listed, still to be removed.
    leftover: Vec<u64>,
}

impl Keywords {
    /// Opens the index, or starts an empty one if its list of files is missing, unreadable, or for another `store`. A damaged file is dropped.
    pub fn open(dir: &Dir, store: u128) -> io::Result<Self> {
        Self::with_most(dir, store, SEGMENT_MOST)
    }

    pub fn with_most(dir: &Dir, store: u128, most: u64) -> io::Result<Self> {
        let list = dir.file(LIST)?;
        let mut bytes = vec![0; list.size()? as usize];
        list.read_at(&mut bytes, 0)?;
        let read = unseal(&bytes).filter(|b| b.len() >= 28 && b[..8] == MAGIC[..] && b.len() == 28 + u32_at(b, 24) as usize * 8);
        let known = read.filter(|b| b[8..24] == store.to_le_bytes());
        let ids: Vec<u64> = known.map_or(Vec::new(), |b| (28..b.len()).step_by(8).map(|at| u64_at(b, at)).collect());
        let names = dir.names()?;
        let mut damage = read.is_none() && (!bytes.is_empty() || names.iter().any(|n| segment::id(n).is_some()));
        let mut segments = Vec::new();
        for found in side_by_side(ids.len(), |n| Ok::<_, io::Error>(Segment::open(dir, ids[n])))? {
            match found {
                Ok(s) => segments.push(Arc::new(s)),
                Err(e) if unreadable(&e) => damage = true,
                Err(e) => return Err(e),
            }
        }
        let highest = names.iter().filter_map(|n| segment::id(n)).max().unwrap_or(0);
        let index = Self {
            dir: dir.clone(),
            store,
            most,
            parts: RwLock::new(Arc::new(Parts { segments, buffers: vec![Arc::default()] })),
            current: RwLock::default(),
            cache: Cache::default(),
            writer: Mutex::default(),
            upkeep: Mutex::new(Upkeep { last_id: highest, leftover: Vec::new() }),
            unsure: AtomicBool::new(false),
            damage: AtomicBool::new(damage),
        };
        let parts = index.parts();
        if known.is_none() || parts.segments.len() != ids.len() {
            index.list(&parts.segments)?;
        }
        let listed: HashSet<String> = parts.segments.iter().map(|s| segment::name(s.id)).collect();
        for name in names.iter().filter(|n| segment::id(n).is_some() && !listed.contains(*n)) {
            dir.remove(name)?;
        }
        dir.sync()?;
        index.count();
        Ok(index)
    }

    /// Finds each page's newest version, and adds up its chunks from every file that has some.
    fn count(&self) {
        let mut sizes: HashMap<u32, (u64, u64, u64)> = HashMap::new();
        for s in &self.parts().segments {
            for p in 0..s.table.page.len() {
                let lsn = s.table.text_lsn[p];
                let size = sizes.entry(s.table.page[p]).or_default();
                if lsn > size.0 {
                    *size = (lsn, 0, 0);
                }
                if lsn == size.0 {
                    let (chunks, words) = s.table.size(p);
                    (size.1, size.2) = (size.1 + chunks, size.2 + words);
                }
            }
        }
        let mut current = Versions::default();
        sizes.into_iter().for_each(|(page, (lsn, chunks, words))| current.set(page, lsn, chunks, words));
        *self.current.write().unwrap() = Arc::new(current);
    }

    fn parts(&self) -> Arc<Parts> {
        self.parts.read().unwrap().clone()
    }

    fn list(&self, segments: &[Arc<Segment>]) -> io::Result<()> {
        let mut b = MAGIC.to_vec();
        b.extend_from_slice(&self.store.to_le_bytes());
        b.extend_from_slice(&(segments.len() as u32).to_le_bytes());
        segments.iter().for_each(|s| b.extend_from_slice(&s.id.to_le_bytes()));
        self.dir.sync()?;
        self.dir.replace(LIST, &seal(b))
    }

    /// Whether every file could be read, since `open`.
    pub fn whole(&self) -> bool {
        !self.damage.load(SeqCst)
    }

    fn current(&self) -> Arc<Versions> {
        self.current.read().unwrap().clone()
    }

    /// The page's `text_lsn` and how many chunks it has. None if it was never put, or purged.
    pub fn version(&self, page: u32) -> Option<(u64, usize)> {
        let (text_lsn, chunks, _) = self.current().get(page);
        (text_lsn > 0).then_some((text_lsn, chunks as usize))
    }

    pub fn pages(&self) -> Pages {
        let current = self.current();
        let leaves = current.leaves.iter().enumerate().filter_map(|(at, leaf)| Some((at, leaf.as_ref()?)));
        leaves.flat_map(|(at, leaf)| (0..LEAF).filter(|p| leaf.text_lsn[*p] > 0).map(move |p| (at * LEAF + p) as u32)).collect()
    }

    pub fn len(&self) -> usize {
        self.current().chunks as usize
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The size of each file.
    pub fn files(&self) -> Vec<u64> {
        self.parts().segments.iter().map(|s| s.bytes).collect()
    }

    pub fn read_ahead(&self) -> io::Result<()> {
        self.parts().segments.iter().try_for_each(|s| s.read_ahead())
    }

    /// Adds a page's chunks. A newer `text_lsn` replaces what the page had, an older one changes nothing, and the same one adds what is missing.
    pub fn put(&self, page: u32, text_lsn: u64, chunks: &[(u32, &str)]) -> io::Result<()> {
        check_put(page, text_lsn, chunks.iter().map(|c| c.0))?;
        let count = |(number, text): &(u32, &str)| {
            let (length, words) = words::count(text);
            (*number, length.max(1), words)
        };
        let mut ready: Vec<Counted> = chunks.iter().map(count).collect();
        let _one = self.writer.lock().unwrap();
        let old = self.version(page).filter(|(lsn, _)| *lsn >= text_lsn);
        if let Some((lsn, count)) = old {
            if lsn > text_lsn {
                return Ok(());
            }
            let there = self.numbers(page, lsn);
            debug_assert_eq!(there.len(), count);
            ready.retain(|(number, ..)| !there.contains(number));
            if ready.is_empty() {
                return Ok(());
            }
        }
        let (mut count, mut words) = (ready.len() as u64, ready.iter().map(|c| u64::from(c.1)).sum::<u64>());
        if old.is_some() {
            let (_, chunks, more) = self.current().get(page);
            (count, words) = (count + chunks, words + more);
        }
        let parts = self.parts();
        let mut buffer = parts.buffers.last().unwrap().write().unwrap();
        buffer.put(page, text_lsn, &ready);
        Arc::make_mut(&mut self.current.write().unwrap()).set(page, text_lsn, count, words);
        Ok(())
    }

    fn numbers(&self, page: u32, text_lsn: u64) -> HashSet<u32> {
        let mut found = HashSet::new();
        let mut look = |t: &Table, places: &mut dyn Iterator<Item = usize>| {
            for p in places.filter(|p| t.page[*p] == page && t.text_lsn[*p] == text_lsn) {
                found.extend(t.chunks_of(p).map(|c| t.chunks[c as usize].number));
            }
        };
        let parts = self.parts();
        for s in parts.segments.iter().filter(|s| s.pages.contains(page)) {
            look(&s.table, &mut s.table.page.binary_search(&page).into_iter());
        }
        for b in &parts.buffers {
            let b = b.read().unwrap();
            look(&b.table, &mut (0..b.table.page.len()));
        }
        found
    }

    /// Returns once everything put before the call is on disk. Also joins small files.
    pub fn flush(&self) -> io::Result<()> {
        let mut upkeep = self.upkeep.lock().unwrap();
        self.tidy(&mut upkeep)?;
        let full = {
            let _one = self.writer.lock().unwrap();
            let mut parts = (*self.parts()).clone();
            if parts.buffers.last().unwrap().read().unwrap().table.page.is_empty() {
                parts.buffers.pop();
            }
            let full = parts.buffers.clone();
            parts.buffers.push(Arc::default());
            *self.parts.write().unwrap() = Arc::new(parts);
            full
        };
        if !full.is_empty() {
            let guards: Vec<_> = full.iter().map(|b| b.read().unwrap()).collect();
            let inputs: Vec<_> = guards.iter().map(|b| Input::Buffer(b)).collect();
            self.swap(&inputs, &[], full.len(), &mut upkeep)?;
        }
        self.join(&mut upkeep)
    }

    /// Writes `inputs` as new files, lists them in place of `old`, and drops the first `buffers` buffers. A crash leaves the old list or the new.
    fn swap(&self, inputs: &[Input], old: &[Arc<Segment>], buffers: usize, upkeep: &mut Upkeep) -> io::Result<()> {
        let current = self.current();
        let before = upkeep.last_id;
        let new = segment::write(&self.dir, inputs, |page, lsn| lsn > 0 && current.get(page).0 == lsn, self.most, &mut upkeep.last_id);
        let new = new.inspect_err(|_| upkeep.leftover.extend(before + 1..=upkeep.last_id))?;
        let gone: HashSet<u64> = old.iter().map(|s| s.id).collect();
        let mut segments: Vec<_> = self.parts().segments.iter().filter(|s| !gone.contains(&s.id)).cloned().collect();
        segments.extend(new.into_iter().map(Arc::new));
        self.list(&segments).inspect_err(|_| self.unsure.store(true, SeqCst))?;
        {
            let _one = self.writer.lock().unwrap();
            let kept = self.parts().buffers[buffers..].to_vec();
            *self.parts.write().unwrap() = Arc::new(Parts { segments, buffers: kept });
        }
        self.cache.forget(&gone);
        upkeep.leftover.extend(gone);
        self.tidy(upkeep)
    }

    fn tidy(&self, upkeep: &mut Upkeep) -> io::Result<()> {
        if self.unsure.load(SeqCst) {
            return Err(io::Error::other("the list of keyword files may not have reached the disk; open the index again"));
        }
        if upkeep.leftover.is_empty() {
            return Ok(());
        }
        while let Some(id) = upkeep.leftover.last() {
            self.dir.remove(&segment::name(*id))?;
            upkeep.leftover.pop();
        }
        self.dir.sync()
    }

    fn join(&self, upkeep: &mut Upkeep) -> io::Result<()> {
        loop {
            let parts = self.parts();
            let step = |s: &Segment| (s.bytes.max(1) / (self.most / 256).max(1)).max(1).ilog(JOIN as u64);
            let small: Vec<_> = parts.segments.iter().filter(|s| s.bytes * 2 <= self.most).cloned().collect();
            let full = small.iter().map(|s| step(s)).filter(|n| small.iter().filter(|s| step(s) == *n).count() >= JOIN).max();
            let some: Vec<_> = match full {
                Some(n) => small.into_iter().filter(|s| step(s) <= n).collect(),
                None => {
                    let current = self.current();
                    let stale = |s: &Segment| {
                        let old = (0..s.table.page.len()).filter(|p| current.get(s.table.page[*p]).0 != s.table.text_lsn[*p]);
                        old.map(|p| s.table.chunks_of(p).len() + 1).sum::<usize>() * 4 > s.table.chunks.len() + s.table.page.len()
                    };
                    parts.segments.iter().find(|s| stale(s)).cloned().into_iter().collect()
                }
            };
            drop(parts);
            if some.is_empty() {
                return Ok(());
            }
            self.renew(&some, upkeep)?;
        }
    }

    /// Writes files again without what is out of date. One that can't be read goes whole, or what it holds could never be purged.
    fn renew(&self, some: &[Arc<Segment>], upkeep: &mut Upkeep) -> io::Result<()> {
        let inputs: Vec<_> = some.iter().map(|s| Input::Segment(s)).collect();
        let Err(e) = self.swap(&inputs, some, 0, upkeep) else { return Ok(()) };
        self.note(&e);
        let bad: Vec<_> = some.iter().filter(|s| s.all().is_err_and(|e| unreadable(&e))).cloned().collect();
        if bad.is_empty() {
            return Err(e);
        }
        self.swap(&[], &bad, 0, upkeep)?;
        let _one = self.writer.lock().unwrap();
        let mut current = self.current.write().unwrap();
        for (s, p) in bad.iter().flat_map(|s| (0..s.table.page.len()).map(move |p| (s, p))) {
            let (page, (chunks, words)) = (s.table.page[p], s.table.size(p));
            let (lsn, all_chunks, all_words) = current.get(page);
            if lsn == s.table.text_lsn[p] {
                let left = all_chunks.saturating_sub(chunks);
                Arc::make_mut(&mut current).set(page, if left > 0 { lsn } else { 0 }, left, all_words.saturating_sub(words));
            }
        }
        Ok(())
    }

    fn note(&self, e: &io::Error) {
        if unreadable(e) {
            self.damage.store(true, SeqCst);
        }
    }

    /// Returns once no file in use holds a word of these pages, and no search still reads one that did.
    pub fn purge(&self, pages: &[u32]) -> io::Result<()> {
        let mut upkeep = self.upkeep.lock().unwrap();
        self.tidy(&mut upkeep)?;
        let gone: HashSet<u32> = pages.iter().copied().collect();
        {
            let _one = self.writer.lock().unwrap();
            {
                let mut current = self.current.write().unwrap();
                gone.iter().filter(|p| current.get(**p).0 > 0).collect::<Vec<_>>().into_iter().for_each(|p| Arc::make_mut(&mut current).set(*p, 0, 0, 0));
            }
            self.parts().buffers.iter().for_each(|b| b.write().unwrap().forget(&gone));
        }
        let old: Vec<_> = self.parts().segments.iter().filter(|s| pages.iter().any(|p| s.pages.contains(*p))).cloned().collect();
        for s in &old {
            self.renew(std::slice::from_ref(s), &mut upkeep)?;
        }
        for s in &old {
            while Arc::strong_count(s) > 1 {
                std::thread::sleep(Duration::from_micros(200));
            }
        }
        // Again: such a search can have kept a word list since.
        self.cache.forget(&old.iter().map(|s| s.id).collect());
        Ok(())
    }

    /// The pages in `within` that have every one of these words, each anywhere on the page.
    pub fn with_all(&self, words: &str, within: &Pages) -> io::Result<Pages> {
        let hashes: Vec<u64> = words::count(words).1.iter().map(|w| w.0).collect();
        let (parts, current, buffers) = {
            let parts = self.parts.read().unwrap();
            let held: Vec<_> = parts.buffers.iter().map(|b| b.read().unwrap()).collect();
            (parts.clone(), self.current(), held.iter().map(|b| b.holding(&hashes)).collect::<Vec<_>>())
        };
        let mut lists: Vec<Vec<(&Table, Arc<Postings>)>> = Vec::with_capacity(hashes.len());
        for (word, hash) in hashes.iter().enumerate() {
            let mut list: Vec<_> = buffers.iter().map(|(table, lists)| (table, lists[word].clone())).collect();
            for segment in &parts.segments {
                match self.cache.get(segment, *hash) {
                    Err(e) if unreadable(&e) => self.note(&e),
                    read => list.push((&segment.table, read?)),
                }
            }
            lists.push(list);
        }
        // The rarest word first, so the others have few pages left to look for.
        lists.sort_by_cached_key(|list| list.iter().map(|(_, l)| u64::from(l.count)).sum::<u64>());
        let mut left = within.clone();
        for list in lists {
            let mut on = Pages::new();
            for (table, postings) in list {
                postings.each(|chunk, _| {
                    let place = table.chunks[chunk as usize].page as usize;
                    let page = table.page[place];
                    if left.contains(page) && current.get(page).0 == table.text_lsn[place] {
                        on.insert(page);
                    }
                });
            }
            left = on;
            if left.is_empty() {
                break;
            }
        }
        Ok(left)
    }

    /// The `count` best chunks for `query`, best first by BM25+ times `Hit::share`, among the pages in `within`, or among every page with `None`. Only the first
    /// `WORDS` different words of `query` count.
    pub fn search(&self, query: &str, within: Option<&Pages>, count: usize) -> io::Result<Vec<Hit>> {
        Ok(self.search_each(&[query], within, count)?.remove(0))
    }

    /// What `search` finds for each of these queries. Those that share most of their words take little longer than one.
    pub fn search_each<Q: AsRef<str>>(&self, queries: &[Q], within: Option<&Pages>, count: usize) -> io::Result<Vec<Vec<Hit>>> {
        let asked: Vec<Vec<(u64, u32)>> = queries.iter().map(|q| words::count_first(q.as_ref(), WORDS).1).collect();
        let mut words: Vec<u64> = asked.iter().flatten().map(|w| w.0).collect();
        words.sort_unstable();
        words.dedup();
        if words.is_empty() || count == 0 {
            return Ok(vec![Vec::new(); queries.len()]);
        }
        // All three as of one moment, so an edited page is found in its old version or its new one.
        let (parts, current, buffers) = {
            let parts = self.parts.read().unwrap();
            let held: Vec<_> = parts.buffers.iter().map(|b| b.read().unwrap()).collect();
            (parts.clone(), self.current(), held.iter().map(|b| b.holding(&words)).collect::<Vec<_>>())
        };
        let tables: Vec<&Table> = buffers.iter().map(|b| &b.0).chain(parts.segments.iter().map(|s| &s.table)).collect();
        let counts = |t: &Table, chunk: u32| {
            let place = t.chunks[chunk as usize].page as usize;
            let page = t.page[place];
            current.get(page).0 == t.text_lsn[place] && within.is_none_or(|w| w.contains(page))
        };

        let tally = |table: &Table, list: &Postings, among: Option<&Pages>| {
            let mut n = 0;
            list.each(|chunk, _| n += u64::from(counts(table, chunk) && among.is_none_or(|p| p.contains(table.page[table.chunks[chunk as usize].page as usize]))));
            n
        };

        let own = within.map(|w| Sample::new(w, &current, &parts.segments));
        let (total, length) = own.as_ref().map_or((current.chunks as f64, current.words as f64), |o| (o.chunks as f64 * o.each, o.words as f64 * o.each));
        let average = if total > 0.0 { length / total } else { 1.0 };
        // Every file's lists, and in how many chunks of the sample each word is. Many files are read at once.
        let read = side_by_side(tables.len(), |i| {
            let Some(s) = i.checked_sub(buffers.len()) else {
                let lists = buffers[i].1.clone();
                let found = own.as_ref().map(|own| lists.iter().map(|l| tally(tables[i], l, Some(&own.pages))).collect::<Vec<_>>());
                return Ok((lists, found));
            };
            let list = |hash| match self.cache.get(&parts.segments[s], hash) {
                Err(e) if unreadable(&e) => {
                    self.note(&e);
                    Ok(Arc::default())
                }
                read => read,
            };
            let lists = words.iter().map(|hash| list(*hash)).collect::<io::Result<Vec<_>>>()?;
            let found = own.as_ref().map(|own| lists.iter().map(|l| own.holding(s, l)).collect());
            Ok::<_, io::Error>((lists, found))
        })?;
        let rarity = side_by_side(words.len(), |word| {
            let tally_all = || tables.iter().zip(&read).map(|(table, (l, _))| tally(table, &l[word], None)).sum::<u64>() as f64;
            let holding = match &own {
                None => {
                    let holding = read.iter().map(|(l, _)| u64::from(l[word].count)).sum::<u64>();
                    if holding > RARE { (holding as f64).min(total) } else { tally_all() }
                }
                Some(own) => {
                    let found = read.iter().filter_map(|(_, found)| Some(found.as_ref()?[word])).sum::<u64>();
                    if own.each == 1.0 || found >= SURE { found as f64 * own.each } else { tally_all() }
                }
            };
            Ok::<_, io::Error>(((total.max(holding) - holding + 0.5) / (holding + 0.5) + 1.0).ln())
        })?;

        let mut asks: Vec<Asked> = Vec::with_capacity(asked.len());
        for of in &asked {
            let mut weights = vec![0.0; words.len()];
            for (hash, times) in of {
                let word = words.binary_search(hash).unwrap();
                weights[word] = f64::from(*times) * rarity[word];
            }
            asks.push(Asked { all: weights.iter().sum(), weights, least: Least::new() });
        }
        let found = side_by_side(tables.len(), |i| {
            let mut best: Vec<Best> = asks.iter().map(|a| Best { hits: BinaryHeap::new(), count, least: &a.least }).collect();
            let is_near = i.checked_sub(buffers.len()).is_none_or(|s| within.is_none_or(|w| !w.is_disjoint(&parts.segments[s].pages)));
            if is_near {
                walk(tables[i], &read[i].0, &asks, average, |chunk| counts(tables[i], chunk), &mut best);
            }
            Ok::<_, io::Error>(best.into_iter().map(|b| b.hits).collect::<Vec<_>>())
        })?;
        let mut out = vec![Vec::new(); queries.len()];
        for (query, hits) in found.into_iter().flat_map(|f| f.into_iter().enumerate()) {
            out[query].extend(hits.into_iter().map(|r| r.0));
        }
        for hits in &mut out {
            hits.sort_unstable_by(best_first);
            hits.truncate(count);
        }
        Ok(out)
    }
}

/// One of the queries.
struct Asked {
    /// Of each word, 0 for one that it doesn't have.
    weights: Vec<f64>,
    all: f64,
    /// What a hit needs by now, in whatever file it is.
    least: Least,
}

/// The score that a hit needs to be among the best. It only rises, so one read too early leaves nothing out.
struct Least(AtomicU64);

impl Least {
    fn new() -> Self {
        Self(AtomicU64::new(0))
    }
    /// No score is below 0.
    fn get(&self) -> f64 {
        f64::from_bits(self.0.load(Relaxed))
    }
    fn raise(&self, to: f64) {
        // Two numbers from 0 up have the order of their bits.
        self.0.fetch_max(to.to_bits(), Relaxed);
    }
}

/// Chunks that are looked at together.
const SPAN: usize = 1 << 12;
/// So few of them get their exact scores without a closer look, and as many at a time. After each time the rest needs more.
const AT_ONCE: usize = 64;
/// More than what adding small numbers can lose.
const SLACK: f64 = 1.0 + 1e-4;

/// Scores every chunk of a file that could still make it into the best of a query. For each `SPAN` it adds up what the words give the chunks, only
/// roughly and for all queries at once, the most telling words first. The rest, which can't bring a chunk there by themselves and mostly are the common
/// ones with the long lists, are read only until few chunks are left. Those get their exact scores.
///
/// Some of the words give a chunk at most the sum of what each can give, times the share of all weights that they have together.
fn walk(table: &Table, lists: &[Arc<Postings>], asks: &[Asked], average: f64, counts: impl Fn(u32) -> bool, best: &mut [Best]) {
    let asks: Vec<(usize, &Asked)> = asks.iter().enumerate().filter(|(_, a)| a.all > 0.0).collect();
    let all = asks.iter().map(|(_, a)| a.all).fold(f64::MAX, f64::min);
    let mut words: Vec<Word> = Vec::new();
    for (i, list) in lists.iter().enumerate().filter(|(_, l)| l.count > 0) {
        let weights: Vec<f64> = asks.iter().map(|(_, a)| a.weights[i]).collect();
        words.push(Word { most: weights.iter().fold(0.0, |a: f64, b| a.max(*b)), weights, cursor: Cursor::new(list), blocks: 0..0 });
    }
    let needed = || asks.iter().map(|(_, a)| a.least.get()).fold(f64::MAX, f64::min);
    let bound = |sum: f64, weight: f64| sum * (weight / all).min(1.0) * SLACK;
    let mut rough = vec![(0f32, 0f32); SPAN];
    let mut once = vec![0f32; SPAN];
    let (mut score, mut weight) = (vec![0.0; AT_ONCE * asks.len()], vec![0.0; AT_ONCE * asks.len()]);
    // The words by what they can give here, the least first, each with what it and those before it give together.
    let mut order: Vec<(f64, usize)> = Vec::new();
    let mut sums: Vec<(f64, f64)> = Vec::new();
    let mut left: Vec<(f64, usize)> = Vec::new();
    for from in (0..table.chunks.len()).step_by(SPAN) {
        let chunks = &table.chunks[from..(from + SPAN).min(table.chunks.len())];
        order.clear();
        for (i, w) in words.iter_mut().enumerate() {
            let blocks = &w.cursor.list.blocks;
            let first = w.cursor.list.after(w.blocks.start, from as u32);
            let last = w.cursor.list.after(first, (from + chunks.len() - 1) as u32);
            w.blocks = first..(last + 1).min(blocks.len());
            let here = &blocks[w.blocks.clone()];
            if let (Some(often), Some(shortest)) = (here.iter().map(|b| b.most_often).max(), here.iter().map(|b| b.shortest).min()) {
                order.push((w.most * worth(often, shortest, average), i));
            }
        }
        order.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
        sums.clear();
        sums.push((0.0, 0.0));
        for (most, i) in &order {
            let before = sums[sums.len() - 1];
            sums.push((before.0 + most, before.1 + words[*i].most));
        }
        let least = needed();
        // How many words are not read yet.
        let mut out = sums.partition_point(|s| bound(s.0, s.1) < least).saturating_sub(1);
        if out == order.len() {
            continue;
        }
        rough.fill((0.0, 0.0));
        once.iter_mut().zip(chunks).for_each(|(once, c)| *once = worth(1, c.length, average) as f32);
        let mut to = order.len();
        left.clear();
        loop {
            for (_, i) in &order[out..to] {
                let w = &mut words[*i];
                let most = w.most as f32;
                for block in w.blocks.clone() {
                    w.cursor.open(block);
                    for (chunk, often) in w.cursor.chunks[..w.cursor.count].iter().zip(&w.cursor.often) {
                        // One that is in the span before gets a number that is too large.
                        let at = (*chunk as usize).wrapping_sub(from);
                        if let Some(sum) = rough.get_mut(at) {
                            let worth = if *often == 1 { once[at] } else { worth(*often, chunks[at].length, average) as f32 };
                            *sum = (sum.0 + most * worth, sum.1 + most);
                        }
                    }
                }
            }
            let (least, more) = (needed(), sums[out]);
            let most = |at: usize| bound(f64::from(rough[at].0) + more.0, f64::from(rough[at].1) + more.1);
            if to == order.len() {
                left.extend((0..chunks.len()).filter(|at| rough[*at].1 > 0.0).map(|at| (most(at), at)).filter(|(most, at)| *most >= least && counts((from + at) as u32)));
            } else {
                left.iter_mut().for_each(|c| c.0 = most(c.1));
                left.retain(|c| c.0 >= least);
            }
            if left.len() <= AT_ONCE || out == 0 {
                break;
            }
            (out, to) = (out / 2, out);
        }
        left.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
        for some in left.chunks_mut(AT_ONCE) {
            let least = needed();
            some.sort_unstable_by_key(|c| c.1);
            let some: Vec<u32> = some.iter().filter(|c| c.0 >= least).map(|c| (from + c.1) as u32).collect();
            if some.is_empty() {
                break;
            }
            score.fill(0.0);
            weight.fill(0.0);
            // In the order of the words, so that a score is the same to the last bit whichever way it was found.
            for w in &mut words {
                let mut block = w.blocks.start;
                for (n, chunk) in some.iter().enumerate() {
                    let Some(often) = w.cursor.often(&mut block, *chunk) else { continue };
                    let worth = worth(often, table.chunks[*chunk as usize].length, average);
                    let place = n * asks.len()..(n + 1) * asks.len();
                    for ((score, weight), of) in score[place.clone()].iter_mut().zip(&mut weight[place]).zip(&w.weights) {
                        *score += of * worth;
                        *weight += of;
                    }
                }
            }
            for (n, chunk) in some.iter().enumerate() {
                let c = table.chunks[*chunk as usize];
                for (at, (query, asked)) in asks.iter().enumerate() {
                    let (score, weight) = (score[n * asks.len() + at], weight[n * asks.len() + at]);
                    if weight > 0.0 {
                        // What has all the words comes before what has some of them more often. A share is never above 1.
                        let share = weight / asked.all;
                        best[*query].add(Hit { page: table.page[c.page as usize], text_lsn: table.text_lsn[c.page as usize], number: c.number, score: score * share, share });
                    }
                }
            }
        }
    }
}

/// A word that a file has.
struct Word<'a> {
    /// In each query.
    weights: Vec<f64>,
    /// The most of them.
    most: f64,
    cursor: Cursor<'a>,
    /// Those with chunks of the span.
    blocks: Range<usize>,
}

const END: u32 = u32::MAX;

/// Reads one word's postings, a block at a time.
struct Cursor<'a> {
    list: &'a Postings,
    chunk: u32,
    count: usize,
    block: usize,
    chunks: [u32; BLOCK],
    often: [u32; BLOCK],
}

impl<'a> Cursor<'a> {
    fn new(list: &'a Postings) -> Self {
        Self { list, chunk: 0, count: 0, block: usize::MAX, chunks: [0; BLOCK], often: [0; BLOCK] }
    }

    fn open(&mut self, block: usize) {
        if block != self.block {
            self.block = block;
            self.count = self.list.block(block, &mut self.chunks, &mut self.often);
        }
    }

    /// How often the word is in this chunk. It is in no block before `block`, which moves to the one that could have it.
    fn often(&mut self, block: &mut usize, chunk: u32) -> Option<u32> {
        *block = self.list.after(*block, chunk);
        if *block == self.list.blocks.len() {
            return None;
        }
        self.open(*block);
        self.chunks[..self.count].binary_search(&chunk).ok().map(|at| self.often[at])
    }

    /// Moves on to the first chunk at or after `chunk`.
    fn seek(&mut self, chunk: u32) {
        let block = self.list.after(if self.block == usize::MAX { 0 } else { self.block }, chunk);
        if block == self.list.blocks.len() {
            self.chunk = END;
            return;
        }
        self.open(block);
        self.chunk = self.chunks[self.chunks[..self.count].partition_point(|c| *c < chunk)];
    }
}

/// A hit that is less than another if it comes before it.
struct Ranked(Hit);

impl Ord for Ranked {
    fn cmp(&self, other: &Self) -> Ordering {
        best_first(&self.0, &other.0)
    }
}

impl PartialOrd for Ranked {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl PartialEq for Ranked {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}

impl Eq for Ranked {}

/// The best `count` hits of one file so far, the last of them on top.
struct Best<'a> {
    hits: BinaryHeap<Ranked>,
    count: usize,
    least: &'a Least,
}

impl Best<'_> {
    fn add(&mut self, hit: Hit) {
        if hit.score >= self.least.get() {
            self.hits.push(Ranked(hit));
            if self.hits.len() > self.count {
                self.hits.pop();
            }
            if self.hits.len() == self.count {
                self.least.raise(self.hits.peek().unwrap().0.score);
            }
        }
    }
}
