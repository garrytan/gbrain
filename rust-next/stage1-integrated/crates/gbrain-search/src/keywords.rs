//! Keyword search (BM25+) over small files that are never changed.
//!
//! Puts gather in memory. A flush writes them as one new file, so an edit writes its own page and nothing else. Small files are joined when
//! enough of them have gathered, and a file is written again once a quarter of it is out of date. No file grows past `SEGMENT_MOST`, so
//! neither a join nor a purge costs more as the brain grows.
//!
//! A page's newest `text_lsn` decides which of its entries count. The order of the files never does.

use crate::files::{Dir, seal, u32_at, u64_at, unseal};
use crate::segment::{self, BLOCK, Buffer, Counted, Input, Postings, Segment, Table};
use crate::{Hit, Pages, best_first, words};
use std::collections::{HashMap, HashSet};
use std::io::{self, ErrorKind};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed, Ordering::SeqCst};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

const MAGIC: &[u8; 8] = b"GBLIST01";
const LIST: &str = "files";
pub const SEGMENT_MOST: u64 = 16 << 20;
/// This many files of about the same size are joined.
const JOIN: usize = 8;
const CACHE_BYTES: usize = 128 << 20;
/// Words in more chunks than this are weighed by how many chunks hold them in the whole index. For rarer words only current chunks in the
/// caller's own pages count, so a score can't tell a caller that a rare word occurs in a page it may not read.
const RARE: u64 = 10_000;
/// If fewer than one page in this many may be returned, the search goes page by page.
const FEW: u64 = 32;

const K1: f64 = 1.2;
const B: f64 = 0.45;
const DELTA: f64 = 0.5;

fn worth(often: u32, length: u32, average: f64) -> f64 {
    let often = f64::from(often);
    often * (K1 + 1.0) / (often + K1 * (1.0 - B + B * (f64::from(length.max(1)) / average))) + DELTA
}

const LEAF: usize = 1 << 12;

struct Leaf {
    text_lsn: [AtomicU64; LEAF],
    /// Chunks in the upper 24 bits, words in the lower 40.
    size: [AtomicU64; LEAF],
}

type Leaves = Arc<Vec<Option<Arc<Leaf>>>>;

/// The newest version of every page, and its size.
#[derive(Default)]
struct Current {
    leaves: RwLock<Leaves>,
    chunks: AtomicU64,
    words: AtomicU64,
}

fn version(leaves: &Leaves, page: u32) -> u64 {
    leaves.get(page as usize / LEAF).and_then(|l| l.as_ref()).map_or(0, |l| l.text_lsn[page as usize % LEAF].load(SeqCst))
}

impl Current {
    fn leaves(&self) -> Leaves {
        self.leaves.read().unwrap().clone()
    }

    fn get(&self, page: u32) -> Option<(u64, usize)> {
        let leaves = self.leaves();
        let leaf = leaves.get(page as usize / LEAF)?.as_ref()?;
        let lsn = leaf.text_lsn[page as usize % LEAF].load(SeqCst);
        (lsn > 0).then(|| (lsn, (leaf.size[page as usize % LEAF].load(SeqCst) >> 40) as usize))
    }

    /// Only one caller at a time.
    fn set(&self, page: u32, text_lsn: u64, chunks: u64, words: u64) {
        let (at, place) = (page as usize / LEAF, page as usize % LEAF);
        let mut leaves = self.leaves();
        if leaves.get(at).is_none_or(|l| l.is_none()) {
            let mut all = (*leaves).clone();
            all.resize(all.len().max(at + 1), None);
            all[at] = Some(Arc::new(Leaf { text_lsn: [const { AtomicU64::new(0) }; LEAF], size: [const { AtomicU64::new(0) }; LEAF] }));
            leaves = Arc::new(all);
            *self.leaves.write().unwrap() = leaves.clone();
        }
        let leaf = leaves[at].as_ref().unwrap();
        let old = leaf.size[place].swap(chunks << 40 | words, SeqCst);
        leaf.text_lsn[place].store(text_lsn, SeqCst);
        self.chunks.fetch_add(chunks.wrapping_sub(old >> 40), SeqCst);
        self.words.fetch_add(words.wrapping_sub(old & ((1 << 40) - 1)), SeqCst);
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
    brain: u128,
    most: u64,
    parts: RwLock<Arc<Parts>>,
    current: Current,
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
    /// Opens the index, or starts an empty one if its list of files is missing, unreadable, or from another brain. A damaged file is dropped.
    pub fn open(dir: &Dir, brain: u128) -> io::Result<Self> {
        Self::with_most(dir, brain, SEGMENT_MOST)
    }

    pub fn with_most(dir: &Dir, brain: u128, most: u64) -> io::Result<Self> {
        let list = dir.file(LIST)?;
        let mut bytes = vec![0; list.size()? as usize];
        list.read_at(&mut bytes, 0)?;
        let known = unseal(&bytes).filter(|b| b.len() >= 28 && b[..8] == MAGIC[..] && b[8..24] == brain.to_le_bytes() && b.len() == 28 + u32_at(b, 24) as usize * 8);
        let ids: Vec<u64> = known.map_or(Vec::new(), |b| (28..b.len()).step_by(8).map(|at| u64_at(b, at)).collect());
        let names = dir.names()?;
        let mut damage = known.is_none() && (!bytes.is_empty() || names.iter().any(|n| n.starts_with("words-")));
        let mut segments = Vec::new();
        for id in &ids {
            match Segment::open(dir, *id) {
                Ok(s) => segments.push(Arc::new(s)),
                Err(e) if matches!(e.kind(), ErrorKind::InvalidData | ErrorKind::UnexpectedEof) => damage = true,
                Err(e) => return Err(e),
            }
        }
        let highest = names.iter().filter_map(|n| u64::from_str_radix(n.strip_prefix("words-")?, 16).ok()).max().unwrap_or(0);
        let index = Self {
            dir: dir.clone(),
            brain,
            most,
            parts: RwLock::new(Arc::new(Parts { segments, buffers: vec![Arc::default()] })),
            current: Current::default(),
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
        for name in names.iter().filter(|n| n.starts_with("words-") && !listed.contains(*n)) {
            dir.remove(name)?;
        }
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
                    size.1 += s.table.chunks_of(p).len() as u64;
                    size.2 += s.table.chunks_of(p).map(|c| u64::from(s.table.chunks[c as usize].length)).sum::<u64>();
                }
            }
        }
        sizes.into_iter().for_each(|(page, (lsn, chunks, words))| self.current.set(page, lsn, chunks, words));
    }

    fn parts(&self) -> Arc<Parts> {
        self.parts.read().unwrap().clone()
    }

    fn list(&self, segments: &[Arc<Segment>]) -> io::Result<()> {
        let mut b = MAGIC.to_vec();
        b.extend_from_slice(&self.brain.to_le_bytes());
        b.extend_from_slice(&(segments.len() as u32).to_le_bytes());
        segments.iter().for_each(|s| b.extend_from_slice(&s.id.to_le_bytes()));
        self.dir.sync()?;
        self.dir.replace(LIST, &seal(b))
    }

    /// Whether every file could be read, since `open`.
    pub fn whole(&self) -> bool {
        !self.damage.load(SeqCst)
    }

    pub fn version(&self, page: u32) -> Option<(u64, usize)> {
        self.current.get(page)
    }

    pub fn pages(&self) -> Pages {
        let leaves = self.current.leaves();
        let held = leaves.iter().enumerate().filter_map(|(at, l)| Some((at, l.as_ref()?)));
        held.flat_map(|(at, l)| (0..LEAF).filter(|p| l.text_lsn[*p].load(SeqCst) > 0).map(move |p| (at * LEAF + p) as u32)).collect()
    }

    pub fn len(&self) -> usize {
        self.current.chunks.load(SeqCst) as usize
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The size of each file.
    pub fn files(&self) -> Vec<u64> {
        self.parts().segments.iter().map(|s| s.bytes).collect()
    }

    /// Adds a page's chunks. A newer `text_lsn` replaces what the page had, an older one changes nothing, and the same one adds what is missing.
    pub fn put(&self, page: u32, text_lsn: u64, chunks: &[(u32, &str)]) {
        let count = |(number, text): &(u32, &str)| {
            let (length, words) = words::count(text);
            (*number, length, words)
        };
        let mut ready: Vec<Counted> = chunks.iter().map(count).collect();
        let _one = self.writer.lock().unwrap();
        let old = self.version(page).filter(|(lsn, _)| *lsn >= text_lsn);
        if let Some((lsn, count)) = old {
            if lsn > text_lsn {
                return;
            }
            let there = self.numbers(page, lsn);
            debug_assert_eq!(there.len(), count);
            ready.retain(|(number, ..)| !there.contains(number));
            if ready.is_empty() {
                return;
            }
        }
        let parts = self.parts();
        parts.buffers.last().unwrap().write().unwrap().put(page, text_lsn, &ready);
        let (mut count, mut words) = (ready.len() as u64, ready.iter().map(|c| u64::from(c.1)).sum::<u64>());
        if old.is_some() {
            let size = self.current.leaves()[page as usize / LEAF].as_ref().unwrap().size[page as usize % LEAF].load(SeqCst);
            count += size >> 40;
            words += size & ((1 << 40) - 1);
        }
        self.current.set(page, text_lsn, count, words);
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
        let leaves = self.current.leaves();
        let before = upkeep.last_id;
        let new = segment::write(&self.dir, inputs, |page, lsn| lsn > 0 && version(&leaves, page) == lsn, self.most, &mut upkeep.last_id);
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
                    let leaves = self.current.leaves();
                    let stale = |s: &Segment| {
                        let old = (0..s.table.page.len()).filter(|p| version(&leaves, s.table.page[*p]) != s.table.text_lsn[*p]);
                        old.map(|p| s.table.chunks_of(p).len() + 1).sum::<usize>() * 4 > s.table.chunks.len() + s.table.page.len()
                    };
                    parts.segments.iter().find(|s| stale(s)).cloned().into_iter().collect()
                }
            };
            drop(parts);
            if some.is_empty() {
                return Ok(());
            }
            let inputs: Vec<_> = some.iter().map(|s| Input::Segment(s)).collect();
            self.swap(&inputs, &some, 0, upkeep).inspect_err(|e| self.note(e))?;
        }
    }

    fn note(&self, e: &io::Error) {
        if e.kind() == ErrorKind::InvalidData {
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
            for page in &gone {
                if self.version(*page).is_some() {
                    self.current.set(*page, 0, 0, 0);
                }
            }
            self.parts().buffers.iter().for_each(|b| b.write().unwrap().forget(&gone));
        }
        let old: Vec<_> = self.parts().segments.iter().filter(|s| pages.iter().any(|p| s.pages.contains(*p))).cloned().collect();
        for s in &old {
            self.swap(&[Input::Segment(s)], std::slice::from_ref(s), 0, &mut upkeep).inspect_err(|e| self.note(e))?;
        }
        for s in &old {
            while Arc::strong_count(s) > 1 {
                std::thread::sleep(Duration::from_micros(200));
            }
        }
        Ok(())
    }

    /// The `count` best chunks for `query`, best first, among the pages in `within`.
    pub fn search(&self, query: &str, within: Option<&Pages>, count: usize) -> io::Result<Vec<Hit>> {
        let words = words::count(query).1;
        if words.is_empty() || count == 0 {
            return Ok(Vec::new());
        }
        let parts = self.parts();
        let leaves = self.current.leaves();
        let buffers: Vec<_> = parts.buffers.iter().map(|b| b.read().unwrap()).collect();
        let tables: Vec<&Table> = buffers.iter().map(|b| &b.table).chain(parts.segments.iter().map(|s| &s.table)).collect();
        let counts = |t: &Table, chunk: u32| {
            let place = t.chunks[chunk as usize].page as usize;
            let page = t.page[place];
            version(&leaves, page) == t.text_lsn[place] && within.is_none_or(|w| w.contains(page))
        };

        let total = self.current.chunks.load(Relaxed).max(1);
        let average = (self.current.words.load(Relaxed) as f64 / total as f64).max(1e-9);
        let mut lists: Vec<Vec<Arc<Postings>>> = vec![Vec::with_capacity(words.len()); tables.len()];
        let mut weights = Vec::with_capacity(words.len());
        for (hash, times) in &words {
            let mut holding = 0;
            for (i, table) in tables.iter().enumerate() {
                let list = match i.checked_sub(buffers.len()) {
                    None => Arc::new(buffers[i].terms.get(hash).map_or(Postings::default(), |l| Postings::new(l, &table.chunks))),
                    Some(s) => match self.cache.get(&parts.segments[s], *hash) {
                        Err(e) if e.kind() == ErrorKind::InvalidData => {
                            self.note(&e);
                            Arc::default()
                        }
                        read => read?,
                    },
                };
                holding += u64::from(list.count);
                lists[i].push(list);
            }
            if holding <= RARE {
                holding = 0;
                for (table, list) in tables.iter().zip(&lists) {
                    list.last().unwrap().each(|chunk, _| holding += u64::from(counts(table, chunk)));
                }
            }
            let holding = holding.min(total) as f64;
            weights.push(f64::from(*times) * ((total as f64 - holding + 0.5) / (holding + 0.5) + 1.0).ln());
        }

        let mut best = Best { hits: Vec::with_capacity(count * 2), count, least: f64::MIN };
        let few = within.filter(|w| w.len() * FEW < parts.segments.iter().map(|s| s.pages.len()).sum::<u64>());
        for (i, (table, lists)) in tables.iter().zip(&lists).enumerate() {
            let mut cursors: Vec<Cursor> = lists.iter().enumerate().filter(|(_, l)| l.count > 0).map(|(word, l)| Cursor::new(l, word, weights[word], average)).collect();
            let least = best.least;
            let mut take = |chunk: u32, cursors: &[Cursor]| {
                if counts(table, chunk) {
                    let c = table.chunks[chunk as usize];
                    let mut score = 0.0;
                    let mut on: Vec<_> = cursors.iter().filter(|x| x.chunk == chunk).collect();
                    on.sort_unstable_by_key(|x| x.word);
                    on.iter().for_each(|x| score += x.weight * worth(x.often[x.at], c.length, average));
                    best.add(Hit { page: table.page[c.page as usize], text_lsn: table.text_lsn[c.page as usize], number: c.number, score });
                }
                best.least
            };
            match few {
                Some(w) if i >= buffers.len() => {
                    for page in (w & &parts.segments[i - buffers.len()].pages).iter() {
                        let range = table.chunks_of(table.page.binary_search(&page).unwrap());
                        let mut from = range.start;
                        loop {
                            cursors.iter_mut().for_each(|c| c.seek(from));
                            let Some(next) = cursors.iter().map(|c| c.chunk).min().filter(|c| range.contains(c)) else { break };
                            take(next, &cursors);
                            from = next + 1;
                        }
                    }
                }
                _ => walk(&mut cursors, least, take),
            }
        }
        Ok(best.done())
    }
}

/// Visits every chunk that could still make it into the best, and skips the rest by the block (block-max WAND).
/// `take` scores a chunk and returns the score a hit now needs.
fn walk(cursors: &mut [Cursor], mut least: f64, mut take: impl FnMut(u32, &[Cursor]) -> f64) {
    loop {
        cursors.sort_unstable_by_key(|c| c.chunk);
        let mut most = 0.0;
        let reach = |most: f64| most * (1.0 + 1e-9) >= least;
        let Some(mut pivot) = cursors.iter().position(|c| {
            most += c.most;
            reach(most)
        }) else {
            return;
        };
        let chunk = cursors[pivot].chunk;
        if chunk == END {
            return;
        }
        while cursors.get(pivot + 1).is_some_and(|c| c.chunk == chunk) {
            pivot += 1;
        }
        let mut next = cursors.get(pivot + 1).map_or(END, |c| c.chunk);
        let mut most = 0.0;
        for c in &mut cursors[..=pivot] {
            let (block_most, block_last) = c.look(chunk);
            most += block_most;
            next = next.min(block_last.saturating_add(1));
        }
        if !reach(most) {
            cursors[..=pivot].iter_mut().filter(|c| c.chunk < next).for_each(|c| c.seek(next));
        } else if cursors[0].chunk == chunk {
            least = take(chunk, &cursors[..=pivot]);
            cursors[..=pivot].iter_mut().for_each(|c| c.seek(chunk + 1));
        } else {
            cursors[..=pivot].iter_mut().filter(|c| c.chunk < chunk).for_each(|c| c.seek(chunk));
        }
    }
}

const END: u32 = u32::MAX;

/// A place in one word's postings.
struct Cursor<'a> {
    list: &'a Postings,
    word: usize,
    weight: f64,
    average: f64,
    most: f64,
    chunk: u32,
    at: usize,
    count: usize,
    block: usize,
    chunks: [u32; BLOCK],
    often: [u32; BLOCK],
    /// The block `look` last saw, the most a chunk in it can score, and its last chunk.
    seen: (usize, f64, u32),
}

impl<'a> Cursor<'a> {
    fn new(list: &'a Postings, word: usize, weight: f64, average: f64) -> Self {
        let often = list.blocks.iter().map(|b| b.most_often).max().unwrap();
        let shortest = list.blocks.iter().map(|b| b.shortest).min().unwrap();
        let mut c = Self { list, word, weight, average, most: weight * worth(often, shortest, average), chunk: 0, at: 0, count: 0, block: usize::MAX, chunks: [0; BLOCK], often: [0; BLOCK], seen: (usize::MAX, 0.0, 0) };
        c.seek(0);
        c
    }

    fn block_with(&self, from: usize, chunk: u32) -> usize {
        let rest = &self.list.blocks[from.min(self.list.blocks.len())..];
        // Mostly the next block or the one after.
        let near = rest.iter().take(4).position(|b| b.last >= chunk);
        from + near.unwrap_or_else(|| rest.partition_point(|b| b.last < chunk))
    }

    /// The most a chunk at or after `chunk` can score, up to the block's last chunk.
    fn look(&mut self, chunk: u32) -> (f64, u32) {
        if self.seen.2 < chunk || self.seen.0 == usize::MAX {
            let block = self.block_with(if self.seen.0 == usize::MAX { self.block } else { self.block.max(self.seen.0) }, chunk);
            let Some(b) = self.list.blocks.get(block) else { return (0.0, END) };
            self.seen = (block, self.weight * worth(b.most_often, b.shortest, self.average), b.last);
        }
        (self.seen.1, self.seen.2)
    }

    /// Moves to the first chunk at or after `chunk`.
    fn seek(&mut self, chunk: u32) {
        if self.block != usize::MAX && self.chunk >= chunk {
            return;
        }
        let from = if self.block == usize::MAX { 0 } else { self.block };
        let block = self.block_with(from, chunk);
        if block >= self.list.blocks.len() {
            self.block = block;
            self.chunk = END;
            return;
        }
        if block != self.block {
            self.block = block;
            self.count = self.list.block(block, &mut self.chunks, &mut self.often);
            self.at = 0;
        }
        self.at += self.chunks[self.at..self.count].partition_point(|c| *c < chunk);
        self.chunk = self.chunks[self.at];
    }
}

struct Best {
    hits: Vec<Hit>,
    count: usize,
    least: f64,
}

impl Best {
    fn add(&mut self, hit: Hit) {
        if hit.score >= self.least {
            let at = self.hits.partition_point(|h| best_first(h, &hit).is_lt());
            self.hits.insert(at, hit);
            self.hits.truncate(self.count);
            if self.hits.len() == self.count {
                self.least = self.hits[self.count - 1].score;
            }
        }
    }

    fn done(self) -> Vec<Hit> {
        self.hits
    }
}
