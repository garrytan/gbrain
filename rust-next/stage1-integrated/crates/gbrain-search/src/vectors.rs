//! Nearest vectors, held in entries of a fixed size that are overwritten in place.
//!
//! | File | Holds |
//! |---|---|
//! | `vectors` | each vector, at its slot's place, as 16-bit floats |
//! | `slots` | for each slot: page, item number, `text_lsn`, what the vector was made from, and its one-bit form |
//! | `head` | which store it belongs to and how many dimensions |
//! | `old-vectors`, `old-slots` | the same two of the store before a rebuild, until the caller has gone through its pages |
//!
//! Slots are places on disk, never names: a slot that is given up is filled with zeros before it is used again. The one-bit forms are also
//! held in memory.
//!
//! A search looks at every vector the caller may read, in three steps: 256 bits of each, all bits of the best of those, and the best of
//! those in full. Each step weighs a vector by the query and that vector alone, so the pages a caller may not read can't change what it
//! finds. An index that learns where vectors lie, by grouping or linking them, can't promise that.

use crate::files::{Dir, Handle, f32_at, seal, u32_at, u64_at, unreadable, unseal};
use crate::quantize::{Code, Piece, Probe, Rotation, dot, from_f16_bytes, pieces, to_f16};
use crate::{Hit, Pages, best_first, check_put};
use gbrain_contract::{crc32c, side_by_side};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{self, ErrorKind};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex, RwLock};

const MAGIC: &[u8; 8] = b"GBVEC003";
const HEAD: &str = "head";
const SLOTS_FILE: &str = "slots";
const VECTORS_FILE: &str = "vectors";
const OLD_SLOTS: &str = "old-slots";
const OLD_VECTORS: &str = "old-vectors";
/// What `slots` holds before the first entry. It's on disk before any vector is, so `vectors` beside an empty `slots` is always a loss, never a
/// first put that didn't finish.
const STARTED: &[u8] = &[0];
const SECTOR: usize = 512;
/// How many vectors go on from the first step to the second, and from the second to the third. More of either finds more of the true nearest
/// vectors and takes longer.
const KEEP: usize = 20_000;
const COMPARE: usize = 300;
/// A search looks again at pages put while it ran. It finds this many without going through every page.
const RECENT: usize = 4096;
/// Slots in a block. A search holds up the puts to one block at a time.
const SLOTS: usize = 1024;
/// A copy reads so many slots at a time, and gives them in pieces of this many bytes.
const COPIED: usize = 1024;
const PIECE: usize = 64 << 10;
/// How many vectors one reader compares in full before it takes the next ones.
const AT_ONCE: usize = 32;
/// So many blocks are worth a thread of their own.
const PART: usize = 256;
/// One vector as it is on the disk, and as numbers.
type Room = (Vec<u8>, Vec<f32>);

/// What a vector was made from: a hash of the model and the text it was given. The same again needs no new embedding.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Origin(pub [u8; 8]);

impl Origin {
    pub fn of(model: &str, text: &str) -> Self {
        let hash = Sha256::new().chain_update((model.len() as u64).to_le_bytes()).chain_update(model).chain_update(text).finalize();
        Self(*hash.first_chunk().unwrap())
    }
}

#[derive(Clone, Copy)]
struct Item {
    number: u32,
    slot: u32,
    sum: u32,
    origin: Origin,
}

struct Held {
    text_lsn: u64,
    /// Which put since `open` it came from.
    put: u64,
    items: Vec<Item>,
}

#[derive(Default)]
struct Known {
    pages: HashMap<u32, Held>,
    /// Puts since `open`, and the pages of the latest ones.
    puts: u64,
    recent: VecDeque<u32>,
    /// No page that has vectors has a higher number.
    highest: u32,
}

/// The one-bit forms of `SLOTS` vectors, side by side.
struct Block {
    used: [u64; SLOTS / 64],
    page: [u32; SLOTS],
    number: [u32; SLOTS],
    factor: [f32; SLOTS],
    /// The first piece of every vector, then the second of every vector, and so on.
    pieces: Vec<Piece>,
}

impl Block {
    fn new(pieces: usize) -> Self {
        Self { used: [0; SLOTS / 64], page: [0; SLOTS], number: [0; SLOTS], factor: [0.0; SLOTS], pieces: vec![[0; 4]; pieces * SLOTS] }
    }

    fn set(&mut self, at: usize, page: u32, number: u32, code: &Code) {
        (self.page[at], self.number[at], self.factor[at]) = (page, number, code.factor);
        code.pieces.iter().enumerate().for_each(|(i, piece)| self.pieces[i * SLOTS + at] = *piece);
        self.used[at / 64] |= 1 << (at % 64);
    }

    fn code(&self, at: usize) -> Code {
        Code { pieces: self.pieces.iter().skip(at).step_by(SLOTS).copied().collect(), factor: self.factor[at] }
    }

    fn clear(&mut self, at: usize) {
        self.used[at / 64] &= !(1 << (at % 64));
        self.pieces.iter_mut().skip(at).step_by(SLOTS).for_each(|piece| *piece = [0; 4]);
    }
}

type Blocks = Vec<Arc<RwLock<Block>>>;

#[derive(Default)]
struct Writer {
    /// Slots that hold only zeros, on disk.
    free: Vec<u32>,
    end: u32,
    /// Slot entries that aren't on disk yet.
    waiting: HashMap<u32, Vec<u8>>,
    /// Slots given up, with the page they held if that is known, still to be filled with zeros.
    given_up: Vec<(u32, Option<u32>)>,
}

/// The files of the store before, and where each vector is in them.
struct Old {
    vectors: Handle,
    slots: Handle,
    slot_of: HashMap<Origin, u32>,
}

/// The vectors of one embedding column.
pub struct Vectors {
    dir: Dir,
    old: Mutex<Option<Old>>,
    rotation: Rotation,
    vectors: Handle,
    slots: Handle,
    known: RwLock<Known>,
    blocks: RwLock<Blocks>,
    writer: Mutex<Writer>,
    /// Held by the one flush or purge that may run at a time.
    upkeep: Mutex<()>,
    /// Set when a failed sync leaves it unknown what the disk holds.
    unsure: AtomicBool,
    damage: AtomicBool,
}

struct Entry {
    page: u32,
    number: u32,
    text_lsn: u64,
    sum: u32,
    origin: Origin,
    code: Code,
}

impl Entry {
    const FIXED: usize = 32;

    fn write(&self, words: usize) -> Vec<u8> {
        let mut b = Vec::with_capacity(Self::FIXED + words * 8 + 4);
        b.extend_from_slice(&self.page.to_le_bytes());
        b.extend_from_slice(&self.number.to_le_bytes());
        b.extend_from_slice(&self.text_lsn.to_le_bytes());
        b.extend_from_slice(&self.sum.to_le_bytes());
        b.extend_from_slice(&self.code.factor.to_le_bytes());
        b.extend_from_slice(&self.origin.0);
        self.code.pieces.as_flattened()[..words].iter().for_each(|w| b.extend_from_slice(&w.to_le_bytes()));
        seal(b)
    }

    fn read(bytes: &[u8]) -> Option<Self> {
        let b = unseal(bytes)?;
        let word = |w: &[u8]| w.as_chunks::<8>().0.first().map_or(0, |w| u64::from_le_bytes(*w));
        let piece = |p: &[u8]| std::array::from_fn(|i| p.get(i * 8..).map_or(0, word));
        let code = Code { pieces: b[Self::FIXED..].chunks(size_of::<Piece>()).map(piece).collect(), factor: f32_at(b, 20) };
        let origin = Origin(u64_at(b, 24).to_le_bytes());
        Some(Self { page: u32_at(b, 0), number: u32_at(b, 4), text_lsn: u64_at(b, 8), sum: u32_at(b, 16), origin, code })
    }
}

/// Whose the vectors are.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Of {
    /// The brain's number, which it keeps.
    pub brain: u128,
    /// The store's. One that is made again gets a new one, and page numbers mean something else in it.
    pub made: u128,
}

/// Puts the files of the store before aside. Cut short by a crash, it goes on where it was.
fn set_aside(dir: &Dir) -> io::Result<()> {
    let names = dir.names()?;
    let has = |name: &str| names.iter().any(|n| n == name);
    // Two old ones are from a rebuild whose pages nobody has gone through to the end yet, and hold more than those made since. One alone is
    // left from a crash.
    let stay = has(OLD_VECTORS) && has(OLD_SLOTS);
    let whole = has(VECTORS_FILE) && has(SLOTS_FILE);
    for (now, old) in [(VECTORS_FILE, OLD_VECTORS), (SLOTS_FILE, OLD_SLOTS)].into_iter().filter(|(now, _)| has(now)) {
        if !stay && (whole || !has(old)) { dir.rename(now, old) } else { dir.remove(now) }?;
    }
    dir.sync()
}

impl Vectors {
    /// Opens the index, or starts an empty one. These can be the only copies, so if there are vectors for another brain or embedding size, or
    /// a damaged `head` leaves that open, or `slots` no longer says whose they are, it refuses and changes nothing. If this brain's store was
    /// made again, the index starts empty, and `take` still finds their vectors until `checked`.
    pub fn open(dir: &Dir, of: Of, dims: usize) -> io::Result<Self> {
        let rotation = Rotation::new(dims);
        let mut head = MAGIC.to_vec();
        head.extend_from_slice(&(dims as u32).to_le_bytes());
        head.extend_from_slice(&of.brain.to_le_bytes());
        head.extend_from_slice(&of.made.to_le_bytes());
        let head = seal(head);
        let mut found = vec![0; dir.size(HEAD)?.min(64) as usize];
        if !found.is_empty() && let Err(e) = dir.file(HEAD)?.read_at(&mut found, 0) {
            if !unreadable(&e) {
                return Err(e);
            }
            found.clear();
        }
        let was = unseal(&found).filter(|b| b.len() == 44);
        let is_ours = was.is_some_and(|b| b[..28] == head[..28]);
        let (vectors, slots) = (dir.size(VECTORS_FILE)?, dir.size(SLOTS_FILE)?);
        let old = dir.size(OLD_VECTORS)?.max(dir.size(OLD_SLOTS)?);
        // What `set_aside` was at when it was cut short is no loss.
        let is_cut = is_ours && found != head && dir.size(OLD_SLOTS)? > 0;
        if vectors > 0 && slots == 0 && !is_cut || !is_ours && vectors.max(slots).max(old) > STARTED.len() as u64 {
            let why = match was {
                Some(b) if b[..8] != MAGIC[..] => "made by another version".to_owned(),
                Some(b) if b[12..28] != of.brain.to_le_bytes() => "made for another brain".to_owned(),
                Some(_) if is_ours => "damaged: its file `slots` is missing or empty".to_owned(),
                Some(b) => format!("made with {} dimensions, not {dims}", u32_at(b, 8)),
                None if unseal(&found).is_some() => "made by another version".to_owned(),
                None => "damaged: its file `head` can't be read".to_owned(),
            };
            let what = format!("{} holds embeddings and is {why}. None were changed. To start without them, move it elsewhere", dir.path().display());
            return Err(io::Error::new(ErrorKind::InvalidInput, what));
        }
        if found != head {
            if is_ours {
                set_aside(dir)?;
            }
            dir.replace(HEAD, &head)?;
        }
        let file = dir.file(SLOTS_FILE)?;
        if file.size()? == 0 {
            file.write_at(STARTED, 0)?;
        }
        let index = Self {
            dir: dir.clone(),
            old: Mutex::default(),
            vectors: dir.file(VECTORS_FILE)?,
            slots: file,
            known: RwLock::default(),
            blocks: RwLock::default(),
            writer: Mutex::default(),
            upkeep: Mutex::default(),
            unsure: AtomicBool::new(false),
            damage: AtomicBool::new(false),
            rotation,
        };
        dir.sync()?;
        // A process that died can have left writes that only the system's memory has. What `load` reads has to be what the disk holds.
        index.vectors.sync()?;
        index.slots.sync()?;
        index.load()?;
        index.load_old()?;
        Ok(index)
    }

    fn load_old(&self) -> io::Result<()> {
        let names = self.dir.names()?;
        if ![OLD_SLOTS, OLD_VECTORS].iter().all(|n| names.iter().any(|m| m == n)) {
            return self.drop_old();
        }
        let (slots, vectors) = (self.dir.file(OLD_SLOTS)?, self.dir.file(OLD_VECTORS)?);
        let read = self.each_slot(&slots, |slot, bytes| Entry::read(bytes).map(|e| (e.origin, slot)))?;
        let slot_of = read.into_iter().flatten().flatten().collect();
        *self.old.lock().unwrap() = Some(Old { vectors, slots, slot_of });
        Ok(())
    }

    fn drop_old(&self) -> io::Result<()> {
        *self.old.lock().unwrap() = None;
        let names = self.dir.names()?;
        let left: Vec<_> = [OLD_SLOTS, OLD_VECTORS].into_iter().filter(|n| names.iter().any(|m| m == n)).collect();
        if left.is_empty() {
            return Ok(());
        }
        left.iter().try_for_each(|n| self.dir.remove(n))?;
        self.dir.sync()
    }

    /// Whether `take` still has to be asked for every page, because the vectors of the store before may be in nothing else yet.
    pub fn has_old(&self) -> bool {
        self.old.lock().unwrap().is_some()
    }

    /// The caller has gone through all its pages, so nothing of the store before is needed any more.
    pub fn checked(&self) -> io::Result<()> {
        if self.old.lock().unwrap().is_some() {
            // What was taken over has to be safe first.
            self.flush()?;
            self.drop_old()?;
        }
        Ok(())
    }

    fn vector_bytes(&self) -> usize {
        self.rotation.width * 2
    }

    fn entry_bytes(&self) -> usize {
        Entry::FIXED + self.rotation.width / 8 + 4
    }

    /// An entry never crosses a disk sector if it fits in one, so a power cut leaves the old entry or the new.
    fn entry_at(&self, slot: u32) -> u64 {
        let (size, slot) = (self.entry_bytes(), slot as usize);
        let each = SECTOR / size;
        slot.checked_div(each).map_or(slot * size.next_multiple_of(SECTOR), |sector| sector * SECTOR + slot % each * size) as u64
    }

    fn vector_at(&self, slot: u32) -> u64 {
        u64::from(slot) * self.vector_bytes() as u64
    }

    fn block(&self, slot: u32) -> Arc<RwLock<Block>> {
        let at = slot as usize / SLOTS;
        let blocks = self.blocks.read().unwrap();
        if let Some(b) = blocks.get(at) {
            return b.clone();
        }
        drop(blocks);
        let mut blocks = self.blocks.write().unwrap();
        let count = blocks.len().max(at + 1);
        blocks.resize_with(count, || Arc::new(RwLock::new(Block::new(pieces(self.rotation.width)))));
        blocks[at].clone()
    }

    /// What `see` makes of every entry of a file of slots, in their order. A cut one is empty. Many are read at once.
    fn each_slot<T: Send>(&self, file: &Handle, see: impl Fn(u32, &[u8]) -> T + Sync) -> io::Result<Vec<Vec<T>>> {
        let len = Some(file.size()?).filter(|n| *n != STARTED.len() as u64).unwrap_or(0);
        // The entries of whole sectors and whole blocks, a few megabytes at a time.
        let first = |part: usize| part as u32 * 24 * SLOTS as u32;
        let parts = (0..).take_while(|part| self.entry_at(first(*part)) < len).count();
        side_by_side(parts, |part| {
            let (from, to) = (self.entry_at(first(part)), self.entry_at(first(part + 1)).min(len));
            let mut buf = vec![0; (to - from) as usize];
            file.read_at(&mut buf, from)?;
            let slots = (first(part)..).map(|slot| (slot, self.entry_at(slot))).take_while(|(_, at)| *at < to);
            let entry = |at: u64| buf.get((at - from) as usize..).and_then(|b| b.get(..self.entry_bytes())).unwrap_or(&[]);
            Ok(slots.map(|(slot, at)| see(slot, entry(at))).collect())
        })
    }

    fn load(&self) -> io::Result<()> {
        enum Slot {
            Unused,
            Damaged,
            Of { page: u32, text_lsn: u64, item: Item },
        }
        let mut w = self.writer.lock().unwrap();
        let mut pages: HashMap<u32, Held> = HashMap::new();
        let mut unused = Vec::new();
        let read = self.each_slot(&self.slots, |slot, bytes| {
            if bytes.iter().all(|b| *b == 0) {
                return Slot::Unused;
            }
            let Some(e) = Entry::read(bytes) else { return Slot::Damaged };
            // Those given up below are cleared again.
            self.block(slot).write().unwrap().set(slot as usize % SLOTS, e.page, e.number, &e.code);
            Slot::Of { page: e.page, text_lsn: e.text_lsn, item: Item { number: e.number, slot, sum: e.sum, origin: e.origin } }
        })?;
        let mut slot = 0;
        for found in read.into_iter().flatten() {
            match found {
                Slot::Unused => unused.push(slot),
                Slot::Damaged => {
                    self.damage.store(true, SeqCst);
                    w.given_up.push((slot, None));
                }
                Slot::Of { page, text_lsn, item } => {
                    let held = pages.entry(page).or_insert(Held { text_lsn, put: 0, items: Vec::with_capacity(2) });
                    if held.text_lsn < text_lsn {
                        w.given_up.extend(held.items.drain(..).map(|i| (i.slot, Some(page))));
                        held.text_lsn = text_lsn;
                    }
                    if held.text_lsn == text_lsn && held.items.iter().all(|i| i.number != item.number) {
                        held.items.push(item);
                    } else {
                        w.given_up.push((slot, Some(page)));
                    }
                }
            }
            slot += 1;
        }
        w.end = slot.max(self.vectors.size()?.div_ceil(self.vector_bytes() as u64) as u32);
        unused.extend(slot..w.end);
        // A put that never got its entry can have left its vector behind. And where a sync failed, zeros can be all that the system shows of a
        // slot that still has its old content on the disk. So the next flush or purge fills each of them again.
        w.given_up.extend(unused.into_iter().map(|slot| (slot, None)));
        w.given_up.iter().for_each(|(slot, _)| self.block(*slot).write().unwrap().clear(*slot as usize % SLOTS));
        pages.shrink_to_fit();
        let highest = pages.keys().max().copied().unwrap_or(0);
        *self.known.write().unwrap() = Known { pages, highest, ..Known::default() };
        Ok(())
    }

    /// Gives the files as they are on the disk, each from its start on, by name and piece. Puts, flushes and purges go on between two pieces, so call
    /// `flush` first. A page that is put meanwhile can be missing. Whoever opens these files with the same store has the rest.
    pub fn copy<E: From<io::Error>>(&self, mut give: impl FnMut(&'static str, &[u8]) -> Result<(), E>) -> Result<(), E> {
        let mut head = vec![0; self.dir.size(HEAD)? as usize];
        self.dir.file(HEAD)?.read_at(&mut head, 0)?;
        give(HEAD, &head)?;
        let ends = [self.slots.size()?, self.vectors.size()?];
        let mut buf = Vec::new();
        for first in (0..).step_by(COPIED) {
            let from = [self.entry_at(first), self.vector_at(first)];
            if from[0] >= ends[0] && from[1] >= ends[1] {
                return Ok(());
            }
            // A slot is filled with zeros and used again only under this lock, so an entry and its vector belong together.
            let one = self.upkeep.lock().unwrap();
            let to = [self.entry_at(first + COPIED as u32), self.vector_at(first + COPIED as u32)];
            let parts = [0, 1].map(|i| (from[i].min(ends[i])..to[i].min(ends[i]), [&self.slots, &self.vectors][i]));
            buf.clear();
            for (range, file) in &parts {
                let was = buf.len();
                buf.resize(was + (range.end - range.start) as usize, 0);
                file.read_at(&mut buf[was..], range.start)?;
            }
            drop(one);
            let (slots, vectors) = buf.split_at((parts[0].0.end - parts[0].0.start) as usize);
            slots.chunks(PIECE).try_for_each(|p| give(SLOTS_FILE, p))?;
            vectors.chunks(PIECE).try_for_each(|p| give(VECTORS_FILE, p))?;
        }
        Ok(())
    }

    /// `open` has read the other file.
    pub fn read_ahead(&self) -> io::Result<()> {
        self.vectors.read_ahead()
    }

    /// Whether every file could be read, since `open`.
    pub fn whole(&self) -> bool {
        !self.damage.load(SeqCst)
    }

    /// The page's `text_lsn` and how many vectors it has. None if it has none.
    pub fn version(&self, page: u32) -> Option<(u64, usize)> {
        self.known.read().unwrap().pages.get(&page).map(|h| (h.text_lsn, h.items.len())).filter(|v| v.1 > 0)
    }

    /// The pages that have vectors.
    pub fn pages(&self) -> Pages {
        self.known.read().unwrap().pages.iter().filter(|(_, h)| !h.items.is_empty()).map(|(p, _)| *p).collect()
    }

    pub fn len(&self) -> usize {
        self.known.read().unwrap().pages.values().map(|h| h.items.len()).sum()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Adds a page's vectors. A newer `text_lsn` replaces what the page had, an older one changes nothing, and the same one adds to it.
    pub fn put(&self, page: u32, text_lsn: u64, items: &[(u32, Origin, &[f32])]) -> io::Result<()> {
        check_put(page, text_lsn, items.iter().map(|i| i.0))?;
        let mut ready = Vec::with_capacity(items.len());
        for (number, origin, vector) in items {
            let v = self.rotation.unit(vector).ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, format!("page {page}, item {number}: not a vector of this column")))?;
            let bytes: Vec<u8> = v.iter().flat_map(|x| to_f16(*x).to_le_bytes()).collect();
            let sum = crc32c(&bytes);
            ready.push((Entry { page, number: *number, text_lsn, sum, origin: *origin, code: Code::new(&v) }, bytes));
        }
        self.add(page, text_lsn, ready)
    }

    /// Puts what a page's new text needs, as far as its last text or the store before had it, and returns the numbers of those that still have
    /// to be made.
    pub fn take(&self, page: u32, text_lsn: u64, items: &[(u32, Origin)]) -> io::Result<Vec<u32>> {
        check_put(page, text_lsn, items.iter().map(|i| i.0))?;
        let mut ready = Vec::with_capacity(items.len());
        let mut missing = Vec::new();
        {
            // While `known` is held nobody else gets a slot of the page's.
            let known = self.known.read().unwrap();
            let held = known.pages.get(&page);
            let old = self.old.lock().unwrap();
            for (number, origin) in items {
                if held.is_some_and(|h| h.text_lsn >= text_lsn && h.items.iter().any(|i| i.number == *number && i.origin == *origin)) {
                    continue;
                }
                let own = held.and_then(|h| h.items.iter().find(|i| i.origin == *origin)).map(|i| {
                    let code = self.block(i.slot).read().unwrap().code(i.slot as usize % SLOTS);
                    self.vector_of(&self.vectors, i.slot, Entry { page, number: *number, text_lsn, sum: i.sum, origin: *origin, code })
                });
                let old = || {
                    let old = old.as_ref()?;
                    let slot = *old.slot_of.get(origin)?;
                    let mut bytes = vec![0; self.entry_bytes()];
                    match old.slots.read_at(&mut bytes, self.entry_at(slot)) {
                        Err(e) if !unreadable(&e) => return Some(Err(e)),
                        _ => {}
                    }
                    let entry = Entry::read(&bytes).filter(|e| e.origin == *origin)?;
                    Some(self.vector_of(&old.vectors, slot, Entry { page, number: *number, text_lsn, ..entry }))
                };
                match own.or_else(old).transpose()?.flatten() {
                    Some(found) => ready.push(found),
                    None => missing.push(*number),
                }
            }
        }
        self.add(page, text_lsn, ready)?;
        Ok(missing)
    }

    /// Those of the page that aren't as these, bit for bit, once these are rounded as `put` does it: missing, others, or more.
    pub fn others(&self, page: u32, items: &[(u32, Origin, &[f32])]) -> io::Result<Vec<u32>> {
        let known = self.known.read().unwrap();
        let held = known.pages.get(&page).map_or(&[][..], |h| &h.items);
        let mut out: Vec<u32> = held
            .iter()
            .map(|h| h.number)
            .filter(|n| items.iter().all(|i| i.0 != *n))
            .collect();
        for (number, origin, vector) in items {
            let v = self.rotation.unit(vector).unwrap_or_default();
            let bytes: Vec<u8> = v.iter().flat_map(|x| to_f16(*x).to_le_bytes()).collect();
            let mut there = vec![0; self.vector_bytes()];
            let same = match held
                .iter()
                .find(|h| h.number == *number && h.origin == *origin)
            {
                Some(h) => {
                    self.vectors.read_at(&mut there, self.vector_at(h.slot))?;
                    there == bytes
                }
                None => false,
            };
            if !same {
                out.push(*number);
            }
        }
        out.sort_unstable();
        Ok(out)
    }

    /// The vector in `slot` of a file, if it's still the one that `entry` says.
    fn vector_of(&self, file: &Handle, slot: u32, entry: Entry) -> io::Result<Option<(Entry, Vec<u8>)>> {
        let mut bytes = vec![0; self.vector_bytes()];
        match file.read_at(&mut bytes, self.vector_at(slot)) {
            Err(e) if !unreadable(&e) => Err(e),
            read => Ok((read.is_ok() && crc32c(&bytes) == entry.sum).then_some((entry, bytes))),
        }
    }

    fn add(&self, page: u32, text_lsn: u64, ready: Vec<(Entry, Vec<u8>)>) -> io::Result<()> {
        let mut w = self.writer.lock().unwrap();
        let (old, same) = match self.known.read().unwrap().pages.get(&page) {
            Some(h) if h.text_lsn > text_lsn => return Ok(()),
            Some(h) => (h.items.clone(), h.text_lsn == text_lsn),
            None => (Vec::new(), false),
        };
        let mut kept: Vec<Item> = if same { old.clone() } else { Vec::new() };
        for (entry, bytes) in ready {
            if kept.iter().any(|i| i.number == entry.number && i.sum == entry.sum && i.origin == entry.origin) {
                continue;
            }
            let slot = w.free.pop().unwrap_or_else(|| {
                w.end += 1;
                w.end - 1
            });
            if let Err(e) = self.vectors.write_at(&bytes, self.vector_at(slot)) {
                let new: Vec<Item> = kept.iter().filter(|k| old.iter().all(|o| o.slot != k.slot)).copied().collect();
                w.given_up.push((slot, Some(page)));
                self.give_up(&mut w, page, &new);
                return Err(e);
            }
            w.waiting.insert(slot, entry.write(self.rotation.width / 64));
            self.block(slot).write().unwrap().set(slot as usize % SLOTS, page, entry.number, &entry.code);
            kept.retain(|i| i.number != entry.number);
            kept.push(Item { number: entry.number, slot, sum: entry.sum, origin: entry.origin });
        }
        let gone: Vec<Item> = old.into_iter().filter(|o| kept.iter().all(|k| k.slot != o.slot)).collect();
        {
            let mut known = self.known.write().unwrap();
            known.puts += 1;
            let put = known.puts;
            known.pages.insert(page, Held { text_lsn, put, items: kept });
            known.highest = known.highest.max(page);
            known.recent.push_back(page);
            if known.recent.len() > RECENT {
                known.recent.pop_front();
            }
        }
        self.give_up(&mut w, page, &gone);
        Ok(())
    }

    fn give_up(&self, w: &mut Writer, page: u32, items: &[Item]) {
        for item in items {
            self.block(item.slot).write().unwrap().clear(item.slot as usize % SLOTS);
            w.waiting.remove(&item.slot);
            w.given_up.push((item.slot, Some(page)));
        }
    }

    fn sync(&self, file: &Handle) -> io::Result<()> {
        file.sync().inspect_err(|_| self.unsure.store(true, SeqCst))
    }

    fn sure(&self) -> io::Result<()> {
        if self.unsure.load(SeqCst) {
            return Err(io::Error::other("a disk sync failed earlier; close the index, then open it again"));
        }
        Ok(())
    }

    /// Returns once everything put before the call is on disk.
    pub fn flush(&self) -> io::Result<()> {
        let _one = self.upkeep.lock().unwrap();
        self.sure()?;
        let (waiting, given_up) = {
            let mut w = self.writer.lock().unwrap();
            (std::mem::take(&mut w.waiting), std::mem::take(&mut w.given_up))
        };
        if let Err(e) = self.write_entries(&waiting) {
            let mut w = self.writer.lock().unwrap();
            let since: HashSet<u32> = w.given_up.iter().map(|g| g.0).collect();
            w.waiting.extend(waiting.into_iter().filter(|(slot, _)| !since.contains(slot)));
            w.given_up.extend(given_up);
            return Err(e);
        }
        self.clear(given_up)
    }

    fn write_entries(&self, waiting: &HashMap<u32, Vec<u8>>) -> io::Result<()> {
        if waiting.is_empty() {
            return Ok(());
        }
        self.sync(&self.vectors)?;
        let mut slots: Vec<_> = waiting.iter().collect();
        slots.sort_unstable();
        for (slot, entry) in slots {
            self.slots.write_at(entry, self.entry_at(*slot))?;
        }
        self.sync(&self.slots)
    }

    /// Fills slots with zeros, the vectors first: until they are gone from the disk, the entry still says whose they were.
    fn clear(&self, mut given_up: Vec<(u32, Option<u32>)>) -> io::Result<()> {
        if given_up.is_empty() {
            return Ok(());
        }
        given_up.sort_unstable();
        let zeros = vec![0; self.vector_bytes().max(self.entry_bytes()) * 64];
        let done = (|| {
            for run in given_up.chunk_by(|a, b| a.0 + 1 == b.0).flat_map(|r| r.chunks(64)) {
                self.vectors.write_at(&zeros[..run.len() * self.vector_bytes()], self.vector_at(run[0].0))?;
            }
            self.sync(&self.vectors)?;
            for (slot, _) in &given_up {
                self.slots.write_at(&zeros[..self.entry_bytes()], self.entry_at(*slot))?;
            }
            self.sync(&self.slots)
        })();
        let mut w = self.writer.lock().unwrap();
        match done {
            Ok(()) => w.free.extend(given_up.iter().rev().map(|(slot, _)| slot)),
            Err(_) => w.given_up.extend(given_up),
        }
        done
    }

    /// Returns once no file holds a vector of these pages. After a rebuild, the files of the store before still can, until `checked`.
    pub fn purge(&self, pages: &[u32]) -> io::Result<()> {
        let _one = self.upkeep.lock().unwrap();
        self.sure()?;
        let pages: HashSet<u32> = pages.iter().copied().collect();
        let gone = {
            let mut w = self.writer.lock().unwrap();
            for page in &pages {
                let held = self.known.write().unwrap().pages.remove(page);
                self.give_up(&mut w, *page, &held.map_or(Vec::new(), |h| h.items));
            }
            // What other pages gave up stays until a flush has written what replaces it.
            let (gone, rest) = std::mem::take(&mut w.given_up).into_iter().partition(|(_, page)| page.is_none_or(|p| pages.contains(&p)));
            w.given_up = rest;
            gone
        };
        self.clear(gone)
    }

    fn room(&self) -> Room {
        (vec![0; self.vector_bytes()], vec![0.0; self.rotation.width])
    }

    fn read_vector(&self, slot: u32, (bytes, out): &mut Room) -> io::Result<()> {
        self.vectors.read_at(bytes, self.vector_at(slot))?;
        from_f16_bytes(bytes, out);
        Ok(())
    }

    /// The vectors with the highest cosine to `query`, best first, among the pages in `within`, or among every page with `None`.
    pub fn search(&self, query: &[f32], within: Option<&Pages>, count: usize) -> io::Result<Vec<Hit>> {
        let query = self.rotation.unit(query).ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, "not a query for this column"))?;
        let before = self.known.read().unwrap().puts;
        // No step needs room for more than every slot.
        let slots = self.blocks.read().unwrap().len() * SLOTS;
        let count = count.min(slots);
        if count == 0 {
            return Ok(Vec::new());
        }
        let mut look = self.promising(&query, within, KEEP.max(count * 64).min(slots), COMPARE.max(count * 10).min(slots));
        look.sort_unstable();

        let mut room = self.room();
        let compare = |room: &mut Room, page: u32, held: &Held, item: &Item| match self.read_vector(item.slot, room) {
            Ok(()) if crc32c(&room.0) == item.sum => Ok(Some(Hit { page, text_lsn: held.text_lsn, number: item.number, score: f64::from(dot(&query, &room.1)), share: 1.0 })),
            Err(e) if !unreadable(&e) => Err(e),
            _ => {
                self.damage.store(true, SeqCst);
                Ok(None)
            }
        };
        // Where the system doesn't have them in memory, each is a wait for the disk of its own.
        let some: Vec<&[(u32, u32)]> = look.chunks(AT_ONCE).collect();
        let read = side_by_side(some.len(), |n| {
            let (mut room, mut hits) = (self.room(), Vec::with_capacity(AT_ONCE));
            for (slot, page) in some[n] {
                // Nothing can take a page's slot while `known` is held, so the vector read is that page's own.
                let known = self.known.read().unwrap();
                let held = known.pages.get(page).filter(|h| h.put <= before);
                if let Some((held, item)) = held.and_then(|h| Some((h, h.items.iter().find(|i| i.slot == *slot)?))) {
                    hits.extend(compare(&mut room, *page, held, item)?);
                }
            }
            Ok::<_, io::Error>(hits)
        })?;
        let mut hits: Vec<Hit> = read.into_iter().flatten().collect();

        // Pages purged or put again since the search began count as they are now. `known` stays held, so every hit is from what its page has at
        // this one moment.
        let known = self.known.read().unwrap();
        hits.retain(|h| known.pages.get(&h.page).is_some_and(|held| held.put <= before));
        let since = (known.puts - before) as usize;
        let mut again: Vec<u32> = if since <= known.recent.len() {
            known.recent.iter().rev().take(since).copied().collect()
        } else {
            known.pages.iter().filter(|(_, held)| held.put > before).map(|(page, _)| *page).collect()
        };
        again.sort_unstable();
        again.dedup();
        for page in again.into_iter().filter(|p| within.is_none_or(|w| w.contains(*p))) {
            let Some(held) = known.pages.get(&page) else { continue };
            for item in &held.items {
                hits.extend(compare(&mut room, page, held, item)?);
            }
        }
        drop(known);
        hits.sort_unstable_by(best_first);
        hits.truncate(count);
        Ok(hits)
    }

    /// The slots worth comparing in full, with their pages.
    fn promising(&self, query: &[f32], within: Option<&Pages>, keep: usize, compare: usize) -> Vec<(u32, u32)> {
        // With so few, all of them would come through.
        if let Some(w) = within.filter(|w| w.len() <= compare as u64) {
            let known = self.known.read().unwrap();
            let all: Vec<_> = w.iter().filter_map(|p| Some((p, known.pages.get(&p)?))).flat_map(|(p, h)| h.items.iter().map(move |i| (i.slot, p))).collect();
            if all.len() <= compare {
                return all;
            }
        }
        let blocks = self.blocks.read().unwrap().clone();
        // One bit for each page, because every vector asks.
        let wanted = within.map(|w| {
            let highest = self.known.read().unwrap().highest;
            let mut bits = vec![0_u64; highest as usize / 64 + 1];
            w.range(..=highest).for_each(|p| bits[p as usize / 64] |= 1 << (p % 64));
            bits
        });
        let may = |page: u32| wanted.as_ref().map_or(1, |w| w.get(page as usize / 64).map_or(0, |bits| bits >> (page % 64) & 1));
        let part = blocks.len().div_ceil(std::thread::available_parallelism().map_or(1, usize::from)).max(PART);
        let parts = side_by_side(blocks.len().div_ceil(part), |n| {
            let mut first = First::new(query, keep);
            for (b, block) in blocks.iter().enumerate().skip(n * part).take(part) {
                let block = block.read().unwrap();
                for (word, used) in block.used.iter().enumerate().filter(|(_, used)| **used != 0) {
                    let from = word * 64;
                    let mut mask = *used;
                    if wanted.is_some() {
                        mask &= block.page[from..from + 64].iter().enumerate().fold(0, |m, (i, page)| m | may(*page) << i);
                    }
                    first.weigh((b * SLOTS + from) as u32, mask, block.pieces[from..from + 64].as_array().unwrap());
                }
            }
            Ok::<_, std::convert::Infallible>(first)
        });
        let kept = First::best(parts.unwrap_or_else(|never| match never {}), keep);

        let probes = Probe::<4>::of(query);
        let mut gathered = vec![[[0; 4]; 64]; probes.len()];
        let mut best = Vec::with_capacity(kept.len());
        for some in kept.chunks(64) {
            let from = best.len();
            for slot in some {
                let (block, at) = (blocks[*slot as usize / SLOTS].read().unwrap(), *slot as usize % SLOTS);
                // The slot can have been given to another page since the first step.
                if block.used[at / 64] >> (at % 64) & may(block.page[at]) == 1 {
                    gathered.iter_mut().enumerate().for_each(|(p, g)| g[best.len() - from] = block.pieces[p * SLOTS + at]);
                    best.push((block.factor[at], block.page[at], block.number[at], *slot));
                }
            }
            let mut sums = [0; 64];
            probes.iter().zip(&gathered).for_each(|(probe, g)| probe.add(g, &mut sums));
            best[from..].iter_mut().zip(sums).for_each(|(b, sum)| b.0 *= sum as f32);
        }
        if best.len() > compare {
            best.select_nth_unstable_by(compare, |a, b| b.0.total_cmp(&a.0).then((a.1, a.2).cmp(&(b.1, b.2))));
            best.truncate(compare);
        }
        best.into_iter().map(|(_, page, _, slot)| (slot, page)).collect()
    }
}

/// The first step: the best `keep` vectors by their first 256 bits, and every other one that is as good as the last of those.
struct First {
    probe: Probe<3>,
    keep: usize,
    /// How many vectors had each sum, from `least` up.
    counts: Vec<usize>,
    least: usize,
    held: usize,
    kept: Vec<(u32, u32)>,
    pieces: [Piece; 64],
    slots: [u32; 64],
    waiting: usize,
}

impl First {
    fn new(query: &[f32], keep: usize) -> Self {
        let probe = Probe::of(query).swap_remove(0);
        Self { probe, keep, counts: vec![0; Probe::<3>::LIMIT as usize * 2], least: 0, held: 0, kept: Vec::with_capacity(keep * 2), pieces: [[0; 4]; 64], slots: [0; 64], waiting: 0 }
    }

    /// Takes the vectors that `mask` names out of the 64 from slot `from` on.
    fn weigh(&mut self, from: u32, mask: u64, pieces: &[Piece; 64]) {
        if mask == !0 {
            return self.add(pieces, &std::array::from_fn(|i| from + i as u32), 64);
        }
        let mut left = mask;
        while left != 0 {
            let i = left.trailing_zeros();
            left &= left - 1;
            (self.pieces[self.waiting], self.slots[self.waiting]) = (pieces[i as usize], from + i);
            self.waiting += 1;
            if self.waiting == 64 {
                let (pieces, slots) = (self.pieces, self.slots);
                self.add(&pieces, &slots, 64);
                self.waiting = 0;
            }
        }
    }

    fn add(&mut self, pieces: &[Piece; 64], slots: &[u32; 64], count: usize) {
        let mut sums = [0; 64];
        self.probe.add(pieces, &mut sums);
        for (sum, slot) in sums.iter().zip(slots).take(count) {
            let sum = (sum + Probe::<3>::LIMIT) as usize;
            if sum >= self.least {
                self.counts[sum] += 1;
                self.held += 1;
                self.kept.push((sum as u32, *slot));
            }
        }
        while self.held - self.counts[self.least] >= self.keep {
            self.held -= self.counts[self.least];
            self.least += 1;
        }
        if self.kept.len() > self.keep * 4 + 64 {
            self.kept.retain(|(sum, _)| *sum as usize >= self.least);
        }
    }

    /// The best of all vectors, when each of `parts` has weighed some of them. What a part left out is worse than `keep` of its own.
    fn best(mut parts: Vec<Self>, keep: usize) -> Vec<u32> {
        for p in &mut parts {
            let (pieces, slots) = (p.pieces, p.slots);
            p.add(&pieces, &slots, p.waiting);
        }
        let mut least = parts.iter().map(|p| p.least).max().unwrap_or(0);
        let with = |sum: usize| parts.iter().map(|p| p.counts[sum]).sum::<usize>();
        let mut held: usize = (least..Probe::<3>::LIMIT as usize * 2).map(with).sum();
        while held - with(least) >= keep {
            held -= with(least);
            least += 1;
        }
        parts.into_iter().flat_map(|p| p.kept).filter(|(sum, _)| *sum as usize >= least).map(|(_, slot)| slot).collect()
    }
}
