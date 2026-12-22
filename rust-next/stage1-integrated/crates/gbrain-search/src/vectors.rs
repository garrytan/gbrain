//! Nearest vectors, held in entries of a fixed size that are overwritten in place.
//!
//! | File | Holds |
//! |---|---|
//! | `vectors` | each vector, at its slot's place, as 16-bit floats |
//! | `slots` | for each slot: page, item number, `text_lsn`, group, and the vector's one-bit form |
//! | `centres` | the centre of each group |
//!
//! Slots are places on disk, never names: a slot that is given up is filled with zeros before it is used again. The one-bit forms are also
//! held in memory, by group. A search looks at the groups nearest to the query, then reads the most promising vectors from disk.
//!
//! Groups split when they grow, so there is no training step and no rebuild. A split rewrites only the slots of its own group.

use crate::files::{Dir, Handle, damaged, f32_at, seal, u32_at, u64_at, unseal};
use crate::quantize::{Code, Probe, Rotation, dot, from_f16_bytes, to_f16};
use crate::{Hit, Pages, best_first};
use gbrain_contract::crc32c;
use std::collections::{HashMap, HashSet};
use std::io::{self, ErrorKind};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex, RwLock};

const MAGIC: &[u8; 8] = b"GBVEC001";
const SECTOR: usize = 512;
/// A group this large splits.
const GROUP_MOST: usize = 1024;
/// Every centre is an average of at least this many vectors.
const CENTRE_LEAST: usize = 32;
const PARTS_MOST: usize = 64;
/// Up to this many vectors are compared one by one.
const COMPARE_ALL: usize = 1000;

/// How hard a search looks. More of either finds more of the true nearest vectors and takes longer.
#[derive(Clone, Copy, Debug)]
pub struct Effort {
    pub groups: usize,
    pub vectors: usize,
}

impl Default for Effort {
    fn default() -> Self {
        Self { groups: 128, vectors: 160 }
    }
}

#[derive(Clone, Copy)]
struct Item {
    number: u32,
    slot: u32,
    sum: u32,
}

struct Held {
    text_lsn: u64,
    items: Vec<Item>,
}

/// The one-bit forms of a group, side by side.
#[derive(Clone, Default)]
struct Members {
    bits: Vec<u64>,
    offset: Vec<f32>,
    factor: Vec<f32>,
    ones: Vec<u16>,
    page: Vec<u32>,
    slot: Vec<u32>,
}

impl Members {
    fn push(&mut self, page: u32, slot: u32, code: &Code) {
        self.bits.extend_from_slice(&code.bits);
        self.offset.push(code.offset);
        self.factor.push(code.factor);
        self.ones.push(code.ones() as u16);
        self.page.push(page);
        self.slot.push(slot);
    }

    fn remove(&mut self, slot: u32) {
        let Some(i) = self.slot.iter().position(|s| *s == slot) else { return };
        let words = self.bits.len() / self.slot.len();
        let last = self.bits.len() - words;
        self.bits.copy_within(last.., i * words);
        self.bits.truncate(last);
        self.offset.swap_remove(i);
        self.factor.swap_remove(i);
        self.ones.swap_remove(i);
        self.page.swap_remove(i);
        self.slot.swap_remove(i);
    }

    /// Calls `found` with the estimated `query · vector` of each member that `wanted` accepts.
    fn estimate(&self, probe: &Probe, base: f32, wanted: impl Fn(u32) -> bool, mut found: impl FnMut(f32, u32, u32)) {
        let words = self.bits.len() / self.slot.len().max(1);
        for (i, bits) in self.bits.chunks_exact(words.max(1)).enumerate() {
            if wanted(self.page[i]) {
                found(base + probe.estimate(bits, self.ones[i], self.offset[i], self.factor[i]), self.page[i], self.slot[i]);
            }
        }
    }

    fn shrink(&mut self) {
        self.bits.shrink_to_fit();
        self.offset.shrink_to_fit();
        self.factor.shrink_to_fit();
        self.ones.shrink_to_fit();
        self.page.shrink_to_fit();
        self.slot.shrink_to_fit();
    }
}

struct Group {
    id: u32,
    centre: Vec<f32>,
    size: f32,
    members: RwLock<Members>,
}

impl Group {
    fn new(id: u32, centre: Vec<f32>, members: Members) -> Arc<Self> {
        Arc::new(Self { id, size: dot(&centre, &centre), centre, members: RwLock::new(members) })
    }

    fn len(&self) -> usize {
        self.members.read().unwrap().slot.len()
    }
}

/// The groups in use. Never empty.
#[derive(Clone)]
struct Model {
    groups: Vec<Arc<Group>>,
    place: HashMap<u32, usize>,
    /// The centres' own one-bit forms, to find the nearest groups quickly.
    heads: Members,
}

impl Model {
    fn new(groups: Vec<Arc<Group>>, width: usize) -> Arc<Self> {
        let groups = if groups.is_empty() { vec![Group::new(0, vec![0.0; width], Members::default())] } else { groups };
        let (mut heads, zero) = (Members::default(), vec![0.0; width]);
        groups.iter().enumerate().for_each(|(i, g)| heads.push(0, i as u32, &Code::new(&g.centre, &zero)));
        Arc::new(Self { place: groups.iter().enumerate().map(|(i, g)| (g.id, i)).collect(), groups, heads })
    }

    fn by_id(&self, id: u32) -> &Arc<Group> {
        &self.groups[self.place[&id]]
    }

    /// The `count` groups with the nearest centres, nearest first, each with `query · centre`.
    fn nearest(&self, query: &[f32], count: usize) -> Vec<(f32, f32, &Arc<Group>)> {
        let look = count * 2 + 32;
        let mut near: Vec<(f32, u32)> = Vec::with_capacity(self.groups.len());
        if self.groups.len() <= look {
            near.extend((0..self.groups.len() as u32).map(|i| (0.0, i)));
        } else {
            let probe = Probe::new(query, &vec![0.0; query.len()]);
            self.heads.estimate(&probe, 0.0, |_| true, |dot, _, i| near.push((2.0 * dot - self.groups[i as usize].size, i)));
            near.select_nth_unstable_by(look, |a, b| b.0.total_cmp(&a.0));
            near.truncate(look);
        }
        let exact = |(_, i): (f32, u32)| {
            let group = &self.groups[i as usize];
            let dot = dot(query, &group.centre);
            (2.0 * dot - group.size, dot, group)
        };
        let mut near: Vec<_> = near.into_iter().map(exact).collect();
        near.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
        near.truncate(count);
        near
    }
}

#[derive(Default)]
struct Writer {
    /// Slots that hold only zeros, on disk.
    free: Vec<u32>,
    end: u32,
    next_group: u32,
    group_of: Vec<u32>,
    /// Slot entries that aren't on disk yet.
    waiting: HashMap<u32, Vec<u8>>,
    /// Slots given up, with the page they held if that is known, still to be filled with zeros.
    given_up: Vec<(u32, Option<u32>)>,
    /// Centres of groups that are gone, still to be filled with zeros.
    old_centres: Vec<u32>,
}

/// The vectors of one embedding column.
pub struct Vectors {
    rotation: Rotation,
    vectors: Handle,
    slots: Handle,
    centres: Handle,
    pages: RwLock<HashMap<u32, Held>>,
    model: RwLock<Arc<Model>>,
    writer: Mutex<Writer>,
    /// Held by the one flush or purge that may run at a time.
    upkeep: Mutex<()>,
    /// Set when a failed sync leaves it unknown what the disk holds.
    unsure: AtomicBool,
    damage: AtomicBool,
}

struct Entry<'a> {
    page: u32,
    number: u32,
    text_lsn: u64,
    group: u32,
    sum: u32,
    offset: f32,
    factor: f32,
    bits: &'a [u8],
}

impl<'a> Entry<'a> {
    const HEAD: usize = 32;

    fn write(page: u32, number: u32, text_lsn: u64, group: u32, sum: u32, code: &Code) -> Vec<u8> {
        let mut b = Vec::with_capacity(Self::HEAD + code.bits.len() * 8 + 4);
        b.extend_from_slice(&page.to_le_bytes());
        b.extend_from_slice(&number.to_le_bytes());
        b.extend_from_slice(&text_lsn.to_le_bytes());
        b.extend_from_slice(&group.to_le_bytes());
        b.extend_from_slice(&sum.to_le_bytes());
        b.extend_from_slice(&code.offset.to_le_bytes());
        b.extend_from_slice(&code.factor.to_le_bytes());
        code.bits.iter().for_each(|w| b.extend_from_slice(&w.to_le_bytes()));
        seal(b)
    }

    fn read(bytes: &'a [u8]) -> Option<Self> {
        let b = unseal(bytes)?;
        Some(Self { page: u32_at(b, 0), number: u32_at(b, 4), text_lsn: u64_at(b, 8), group: u32_at(b, 16), sum: u32_at(b, 20), offset: f32_at(b, 24), factor: f32_at(b, 28), bits: &b[Self::HEAD..] })
    }

    fn code(&self) -> Code {
        Code { bits: self.bits.as_chunks::<8>().0.iter().map(|w| u64::from_le_bytes(*w)).collect(), offset: self.offset, factor: self.factor }
    }
}

struct Split {
    from: Arc<Group>,
    centres: Vec<Vec<f32>>,
    parts: HashMap<u32, (usize, Code)>,
}

impl Vectors {
    /// Opens the index, or starts an empty one if the files are missing, unreadable, or belong to another brain or embedding size.
    pub fn open(dir: &Dir, brain: u128, dims: usize) -> io::Result<Self> {
        let rotation = Rotation::new(dims);
        let mut head = MAGIC.to_vec();
        head.extend_from_slice(&brain.to_le_bytes());
        head.extend_from_slice(&(dims as u32).to_le_bytes());
        let head = seal(head);
        let mut found = vec![0; head.len()];
        let centres = dir.file("centres")?;
        let known = centres.read_at(&mut found, 0).is_ok() && found == head;
        let used = centres.size()? > 0 || dir.names()?.iter().any(|n| n == "slots" || n == "vectors");
        if !known {
            for name in ["slots", "vectors", "centres"] {
                dir.remove(name)?;
            }
            dir.replace("centres", &head)?;
        }
        let index = Self {
            vectors: dir.file("vectors")?,
            slots: dir.file("slots")?,
            centres: dir.file("centres")?,
            pages: RwLock::default(),
            model: RwLock::new(Model::new(Vec::new(), rotation.width)),
            writer: Mutex::default(),
            upkeep: Mutex::default(),
            unsure: AtomicBool::new(false),
            damage: AtomicBool::new(used && !known),
            rotation,
        };
        dir.sync()?;
        index.load()?;
        Ok(index)
    }

    fn vector_bytes(&self) -> usize {
        self.rotation.width * 2
    }

    fn entry_bytes(&self) -> usize {
        Entry::HEAD + self.rotation.width / 8 + 4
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

    fn centre_at(&self, id: u32) -> u64 {
        (SECTOR + (id as usize - 1) * (self.rotation.width * 4 + 4)) as u64
    }

    fn load(&self) -> io::Result<()> {
        let mut w = self.writer.lock().unwrap();
        let w = &mut *w;
        let centre_bytes = self.rotation.width * 4 + 4;
        let mut groups = HashMap::from([(0, (vec![0.0; self.rotation.width], Members::default()))]);
        w.next_group = 1 + (self.centres.size()?.saturating_sub(SECTOR as u64) as usize).div_ceil(centre_bytes) as u32;
        let mut buf = vec![0; centre_bytes];
        for id in 1..w.next_group {
            if self.centres.read_at(&mut buf, self.centre_at(id)).is_ok() && buf.iter().any(|b| *b != 0) {
                match unseal(&buf) {
                    Some(b) => drop(groups.insert(id, (b.as_chunks::<4>().0.iter().map(|x| f32::from_le_bytes(*x)).collect(), Members::default()))),
                    None => w.old_centres.push(id),
                }
            }
        }

        let slots_len = self.slots.size()?;
        let mut pages: HashMap<u32, Held> = HashMap::new();
        let mut unused = Vec::new();
        let run = 1 << 13;
        let mut buf = Vec::new();
        let mut slot = 0_u32;
        while self.entry_at(slot) < slots_len {
            let (from, to) = (self.entry_at(slot), self.entry_at(slot + run * 3).min(slots_len));
            buf.resize((to - from) as usize, 0);
            self.slots.read_at(&mut buf, from)?;
            while self.entry_at(slot) < to {
                let at = (self.entry_at(slot) - from) as usize;
                let bytes = buf.get(at..at + self.entry_bytes()).unwrap_or(&[]);
                w.group_of.push(0);
                if bytes.iter().all(|b| *b == 0) {
                    unused.push(slot);
                } else if let Some(entry) = Entry::read(bytes)
                    && let Some((_, members)) = groups.get_mut(&entry.group)
                {
                    let held = pages.entry(entry.page).or_insert(Held { text_lsn: entry.text_lsn, items: Vec::with_capacity(2) });
                    if held.text_lsn < entry.text_lsn {
                        w.given_up.extend(held.items.drain(..).map(|i| (i.slot, Some(entry.page))));
                        held.text_lsn = entry.text_lsn;
                    }
                    if held.text_lsn == entry.text_lsn && held.items.iter().all(|i| i.number != entry.number) {
                        held.items.push(Item { number: entry.number, slot, sum: entry.sum });
                    } else {
                        w.given_up.push((slot, Some(entry.page)));
                    }
                    w.group_of[slot as usize] = entry.group;
                    members.push(entry.page, slot, &entry.code());
                } else {
                    self.damage.store(true, SeqCst);
                    w.given_up.push((slot, None));
                }
                slot += 1;
            }
        }
        w.end = slot.max(self.vectors.size()?.div_ceil(self.vector_bytes() as u64) as u32);
        unused.extend(slot..w.end);
        w.group_of.resize(w.end as usize, 0);

        // A put that never got its entry can have left its vector behind.
        let mut buf = vec![0; self.vector_bytes()];
        for slot in unused {
            buf.fill(0);
            let left = self.vectors.size()?.saturating_sub(self.vector_at(slot)).min(buf.len() as u64) as usize;
            self.vectors.read_at(&mut buf[..left], self.vector_at(slot))?;
            if buf.iter().all(|b| *b == 0) { w.free.push(slot) } else { w.given_up.push((slot, None)) }
        }
        w.free.reverse();
        for (slot, _) in &w.given_up {
            groups.get_mut(&w.group_of[*slot as usize]).unwrap().1.remove(*slot);
        }
        let mut kept = Vec::new();
        for (id, (centre, mut members)) in groups {
            if !members.slot.is_empty() {
                members.shrink();
                kept.push(Group::new(id, centre, members));
            } else if id > 0 {
                w.old_centres.push(id);
            }
        }
        kept.sort_unstable_by_key(|g| g.id);
        pages.shrink_to_fit();
        *self.model.write().unwrap() = Model::new(kept, self.rotation.width);
        *self.pages.write().unwrap() = pages;
        Ok(())
    }

    /// Whether every file could be read, since `open`.
    pub fn whole(&self) -> bool {
        !self.damage.load(SeqCst)
    }

    /// The page's `text_lsn` and how many vectors it has. None if it has none.
    pub fn version(&self, page: u32) -> Option<(u64, usize)> {
        self.pages.read().unwrap().get(&page).map(|h| (h.text_lsn, h.items.len())).filter(|v| v.1 > 0)
    }

    /// The pages that have vectors.
    pub fn pages(&self) -> Pages {
        self.pages.read().unwrap().iter().filter(|(_, h)| !h.items.is_empty()).map(|(p, _)| *p).collect()
    }

    pub fn len(&self) -> usize {
        self.pages.read().unwrap().values().map(|h| h.items.len()).sum()
    }

    /// How many groups there are, and the size of the largest.
    pub fn groups(&self) -> (usize, usize) {
        let model = self.model();
        (model.groups.len(), model.groups.iter().map(|g| g.len()).max().unwrap_or(0))
    }

    pub fn is_empty(&self) -> bool {
        self.pages.read().unwrap().values().all(|h| h.items.is_empty())
    }

    fn model(&self) -> Arc<Model> {
        self.model.read().unwrap().clone()
    }

    /// Adds a page's vectors. A newer `text_lsn` replaces what the page had, an older one changes nothing, and the same one adds to it.
    pub fn put(&self, page: u32, text_lsn: u64, items: &[(u32, &[f32])]) -> io::Result<()> {
        let model = self.model();
        let mut ready = Vec::with_capacity(items.len());
        for (number, vector) in items {
            let v = self.rotation.unit(vector).ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, format!("page {page}, item {number}: not a vector of this column")))?;
            let bytes: Vec<u8> = v.iter().flat_map(|x| to_f16(*x).to_le_bytes()).collect();
            let sum = crc32c(&bytes);
            let group = model.nearest(&v, 1)[0].2.clone();
            ready.push((*number, Code::new(&v, &group.centre), group, v, bytes, sum));
        }

        let mut w = self.writer.lock().unwrap();
        let now = self.model();
        let old = match self.pages.read().unwrap().get(&page) {
            Some(h) if h.text_lsn > text_lsn => return Ok(()),
            Some(h) => h.items.clone(),
            None => Vec::new(),
        };
        let same = self.version(page).is_some_and(|(lsn, _)| lsn == text_lsn);
        let mut kept: Vec<Item> = if same { old.clone() } else { Vec::new() };
        for (number, mut code, mut group, v, bytes, sum) in ready {
            if kept.iter().any(|i| i.number == number && i.sum == sum) {
                continue;
            }
            if !Arc::ptr_eq(&now, &model) {
                group = now.nearest(&v, 1)[0].2.clone();
                code = Code::new(&v, &group.centre);
            }
            let slot = w.free.pop().unwrap_or_else(|| {
                w.group_of.push(0);
                w.end += 1;
                w.end - 1
            });
            if let Err(e) = self.vectors.write_at(&bytes, self.vector_at(slot)) {
                let new: Vec<Item> = kept.iter().filter(|k| old.iter().all(|o| o.slot != k.slot)).copied().collect();
                w.given_up.push((slot, Some(page)));
                self.give_up(&mut w, page, &new);
                return Err(e);
            }
            w.group_of[slot as usize] = group.id;
            w.waiting.insert(slot, Entry::write(page, number, text_lsn, group.id, sum, &code));
            group.members.write().unwrap().push(page, slot, &code);
            kept.retain(|i| i.number != number);
            kept.push(Item { number, slot, sum });
        }
        let gone: Vec<Item> = old.into_iter().filter(|o| kept.iter().all(|k| k.slot != o.slot)).collect();
        self.pages.write().unwrap().insert(page, Held { text_lsn, items: kept });
        self.give_up(&mut w, page, &gone);
        Ok(())
    }

    fn give_up(&self, w: &mut Writer, page: u32, items: &[Item]) {
        let model = self.model();
        for item in items {
            model.by_id(w.group_of[item.slot as usize]).members.write().unwrap().remove(item.slot);
            w.waiting.remove(&item.slot);
            w.given_up.push((item.slot, Some(page)));
        }
    }

    fn sync(&self, file: &Handle) -> io::Result<()> {
        file.sync().inspect_err(|_| self.unsure.store(true, SeqCst))
    }

    fn sure(&self) -> io::Result<()> {
        if self.unsure.load(SeqCst) {
            return Err(io::Error::other("a disk sync failed earlier; open the index again"));
        }
        Ok(())
    }

    /// Returns once everything put before the call is on disk. Also splits groups that have grown.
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
        self.clear(given_up)?;
        self.clear_centres()?;
        self.split_all()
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

    fn clear_centres(&self) -> io::Result<()> {
        let old = {
            let mut w = self.writer.lock().unwrap();
            let model = self.model();
            let empty: Vec<u32> = model.groups.iter().filter(|g| g.id > 0 && g.len() == 0).map(|g| g.id).collect();
            if !empty.is_empty() {
                let kept = model.groups.iter().filter(|g| !empty.contains(&g.id)).cloned().collect();
                *self.model.write().unwrap() = Model::new(kept, self.rotation.width);
                w.old_centres.extend(empty);
            }
            w.old_centres.clone()
        };
        if old.is_empty() {
            return Ok(());
        }
        let zeros = vec![0; self.rotation.width * 4 + 4];
        for id in &old {
            self.centres.write_at(&zeros, self.centre_at(*id))?;
        }
        self.sync(&self.centres)?;
        self.writer.lock().unwrap().old_centres.retain(|id| !old.contains(id));
        Ok(())
    }

    /// Returns once no file holds a vector of these pages. Centres are averages of many vectors and keep their value.
    pub fn purge(&self, pages: &[u32]) -> io::Result<()> {
        let _one = self.upkeep.lock().unwrap();
        self.sure()?;
        let pages: HashSet<u32> = pages.iter().copied().collect();
        let (gone, rest): (Vec<_>, Vec<_>) = {
            let mut w = self.writer.lock().unwrap();
            for page in &pages {
                let held = self.pages.write().unwrap().remove(page);
                self.give_up(&mut w, *page, &held.map_or(Vec::new(), |h| h.items));
            }
            std::mem::take(&mut w.given_up).into_iter().partition(|(_, page)| page.is_none_or(|p| pages.contains(&p)))
        };
        self.writer.lock().unwrap().given_up.extend(rest);
        self.clear(gone)?;
        self.clear_centres()
    }

    fn read_vector(&self, slot: u32, bytes: &mut [u8], out: &mut [f32]) -> io::Result<()> {
        self.vectors.read_at(bytes, self.vector_at(slot))?;
        from_f16_bytes(bytes, out);
        Ok(())
    }

    fn split_all(&self) -> io::Result<()> {
        loop {
            let model = self.model();
            let large: Vec<_> = model.groups.iter().filter(|g| g.len() > GROUP_MOST).cloned().collect();
            if large.is_empty() {
                return Ok(());
            }
            let workers = std::thread::available_parallelism().map_or(1, |n| n.get());
            for some in large.chunks(workers) {
                let splits: Vec<io::Result<Split>> = std::thread::scope(|s| {
                    let running: Vec<_> = some.iter().map(|g| s.spawn(|| self.plan_split(g))).collect();
                    running.into_iter().map(|r| r.join().unwrap()).collect()
                });
                for split in splits {
                    self.split(split?)?;
                }
            }
        }
    }

    fn plan_split(&self, group: &Arc<Group>) -> io::Result<Split> {
        let slots = group.members.read().unwrap().slot.clone();
        let (width, count) = (self.rotation.width, (slots.len() * 3).div_ceil(GROUP_MOST * 2).clamp(2, PARTS_MOST));
        let (mut bytes, mut v) = (vec![0; self.vector_bytes()], vec![0.0; width]);
        let every = slots.len().div_ceil(count * CENTRE_LEAST * 4);
        let mut sample = Vec::new();
        for slot in slots.iter().step_by(every) {
            self.read_vector(*slot, &mut bytes, &mut v)?;
            sample.extend_from_slice(&v);
        }
        let mut centres = average_centres(&sample, width, count);
        let mut parts = HashMap::with_capacity(slots.len());
        if centres.len() > 1 {
            for slot in &slots {
                self.read_vector(*slot, &mut bytes, &mut v)?;
                let part = nearest_centre(&v, &centres);
                parts.insert(*slot, (part, Code::new(&v, &centres[part])));
            }
        }
        if (0..centres.len()).any(|c| parts.values().filter(|p| p.0 == c).count() == slots.len()) || centres.len() < 2 {
            // The vectors are all but identical. Any halves will do.
            centres = vec![centres.swap_remove(0); 2];
            for (i, slot) in slots.iter().enumerate() {
                self.read_vector(*slot, &mut bytes, &mut v)?;
                parts.insert(*slot, (i % 2, Code::new(&v, &centres[0])));
            }
        }
        Ok(Split { from: group.clone(), centres, parts })
    }

    fn split(&self, split: Split) -> io::Result<()> {
        let first = self.writer.lock().unwrap().next_group;
        for (i, centre) in split.centres.iter().enumerate() {
            self.centres.write_at(&seal(centre.iter().flat_map(|x| x.to_le_bytes()).collect()), self.centre_at(first + i as u32))?;
        }
        self.sync(&self.centres)?;

        let mut moved = Vec::new();
        {
            let mut w = self.writer.lock().unwrap();
            w.next_group += split.centres.len() as u32;
            let mut parts = vec![Members::default(); split.centres.len()];
            let (mut bytes, mut v) = (vec![0; self.vector_bytes()], vec![0.0; self.rotation.width]);
            let old = split.from.members.read().unwrap();
            for (slot, page) in old.slot.iter().zip(&old.page) {
                let (part, code) = match split.parts.get(slot) {
                    Some(known) => known.clone(),
                    None => {
                        self.read_vector(*slot, &mut bytes, &mut v)?;
                        let part = nearest_centre(&v, &split.centres);
                        (part, Code::new(&v, &split.centres[part]))
                    }
                };
                let group = first + part as u32;
                parts[part].push(*page, *slot, &code);
                w.group_of[*slot as usize] = group;
                match w.waiting.get_mut(slot) {
                    Some(entry) => {
                        let e = Entry::read(entry).unwrap();
                        *entry = Entry::write(e.page, e.number, e.text_lsn, group, e.sum, &code);
                    }
                    None => moved.push((*slot, group, code)),
                }
            }
            let model = self.model();
            let mut groups: Vec<_> = model.groups.iter().filter(|g| g.id != split.from.id).cloned().collect();
            groups.extend(split.centres.into_iter().zip(parts).enumerate().map(|(i, (centre, mut members))| {
                members.shrink();
                Group::new(first + i as u32, centre, members)
            }));
            *self.model.write().unwrap() = Model::new(groups, self.rotation.width);
            if split.from.id > 0 {
                w.old_centres.push(split.from.id);
            }
        }
        moved.sort_unstable_by_key(|m| m.0);
        let mut bytes = vec![0; self.entry_bytes()];
        let written = (|| {
            for (slot, group, code) in moved {
                self.slots.read_at(&mut bytes, self.entry_at(slot))?;
                let e = Entry::read(&bytes).ok_or_else(|| damaged(format!("vector entry {slot}")))?;
                self.slots.write_at(&Entry::write(e.page, e.number, e.text_lsn, group, e.sum, &code), self.entry_at(slot))?;
            }
            self.sync(&self.slots)
        })();
        // Memory already has the new groups. If the disk doesn't, only opening the index again brings them together.
        written.inspect_err(|_| self.unsure.store(true, SeqCst))?;
        self.clear_centres()
    }

    pub fn search(&self, query: &[f32], within: Option<&Pages>, count: usize) -> io::Result<Vec<Hit>> {
        self.search_with(query, within, count, Effort::default())
    }

    /// The vectors with the highest cosine to `query`, best first, among the pages in `within`.
    pub fn search_with(&self, query: &[f32], within: Option<&Pages>, count: usize, effort: Effort) -> io::Result<Vec<Hit>> {
        let query = self.rotation.unit(query).ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, "not a query for this column"))?;
        self.nearest_to(&query, within, count, effort)
    }

    /// The vectors nearest to any of a page's own, best first. Empty if the page has none.
    pub fn like(&self, page: u32, within: &Pages, count: usize) -> io::Result<Vec<Hit>> {
        let mut own = Vec::new();
        {
            // Nothing can take the slots while `pages` is held.
            let pages = self.pages.read().unwrap();
            let (mut bytes, mut v) = (vec![0; self.vector_bytes()], vec![0.0; self.rotation.width]);
            for item in pages.get(&page).map_or(&[][..], |h| &h.items) {
                self.read_vector(item.slot, &mut bytes, &mut v)?;
                if crc32c(&bytes) == item.sum {
                    own.push(v.clone());
                } else {
                    self.damage.store(true, SeqCst);
                }
            }
        }
        let mut hits = Vec::new();
        for v in &own {
            hits.extend(self.nearest_to(v, Some(within), count, Effort::default())?);
        }
        hits.sort_unstable_by(best_first);
        let mut seen = HashSet::new();
        hits.retain(|h| seen.insert((h.page, h.number)));
        hits.truncate(count);
        Ok(hits)
    }

    /// `query` is a unit vector in the index's own rotation.
    fn nearest_to(&self, query: &[f32], within: Option<&Pages>, count: usize, effort: Effort) -> io::Result<Vec<Hit>> {
        let mut look = self.few(within).unwrap_or_else(|| self.promising(query, within, count, effort));
        let (mut bytes, mut v) = (vec![0; self.vector_bytes()], vec![0.0; self.rotation.width]);
        let mut hits: Vec<Hit> = Vec::new();
        while !look.is_empty() {
            look.sort_unstable();
            look.dedup();
            let mut scored = Vec::with_capacity(look.len());
            for (slot, page) in look.drain(..) {
                self.read_vector(slot, &mut bytes, &mut v)?;
                scored.push((f64::from(dot(query, &v)), page, slot));
            }
            scored.sort_unstable_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));

            let mut good: Vec<Hit> = Vec::with_capacity(count + 1);
            for (score, page, slot) in scored {
                // Past the last place, only equal scores can still matter.
                if good.len() >= count && good[count - 1].score > score {
                    break;
                }
                let pages = self.pages.read().unwrap();
                let Some(held) = pages.get(&page) else { continue };
                let Some(item) = held.items.iter().find(|i| i.slot == slot) else {
                    // The page was put again while this search ran. Look at what it has now.
                    look.extend(held.items.iter().map(|i| (i.slot, page)));
                    continue;
                };
                // Read again: nothing can take the slot while `pages` is held.
                self.read_vector(slot, &mut bytes, &mut v)?;
                if crc32c(&bytes) == item.sum {
                    good.push(Hit { page, text_lsn: held.text_lsn, number: item.number, score: f64::from(dot(query, &v)) });
                } else {
                    self.damage.store(true, SeqCst);
                }
            }
            hits.append(&mut good);
        }
        hits.sort_unstable_by(best_first);
        hits.dedup_by_key(|h| (h.page, h.number));
        hits.truncate(count);
        Ok(hits)
    }

    /// Every slot in question, if there are few enough to compare them all.
    fn few(&self, within: Option<&Pages>) -> Option<Vec<(u32, u32)>> {
        let pages = self.pages.read().unwrap();
        let slots = |(page, held): (u32, &Held)| held.items.iter().map(move |i| (i.slot, page)).collect::<Vec<_>>();
        let mut all = Vec::new();
        match within {
            Some(w) if w.len() <= COMPARE_ALL as u64 => all.extend(w.iter().filter_map(|p| Some(slots((p, pages.get(&p)?)))).flatten()),
            _ if pages.len() <= COMPARE_ALL => all.extend(pages.iter().filter(|(p, _)| within.is_none_or(|w| w.contains(**p))).flat_map(|(p, h)| slots((*p, h)))),
            _ => return None,
        }
        (all.len() <= COMPARE_ALL).then_some(all)
    }

    fn promising(&self, query: &[f32], within: Option<&Pages>, count: usize, effort: Effort) -> Vec<(u32, u32)> {
        let model = self.model();
        // One bit for each page, because every vector in a group asks.
        let wanted = within.map(|w| {
            let mut bits = vec![0_u64; w.max().map_or(0, |m| m as usize / 64 + 1)];
            w.iter().for_each(|p| bits[p as usize / 64] |= 1 << (p % 64));
            bits
        });
        let wanted = |page: u32| wanted.as_ref().is_none_or(|w| w.get(page as usize / 64).is_some_and(|bits| bits >> (page % 64) & 1 == 1));
        // The fewer pages count, the farther away the nearest of them are.
        let share = within.map_or(1.0, |w| (w.len() as f64 / self.pages.read().unwrap().len() as f64).clamp(1e-6, 1.0));
        let groups = ((effort.groups as f64 / share.sqrt()) as usize).min(model.groups.len());
        let keep = effort.vectors.max(count * 2);
        let mut best: Vec<(f32, u32, u32)> = Vec::with_capacity(keep * 4);
        let mut least = f32::MIN;
        for (_, base, group) in model.nearest(query, groups) {
            let probe = Probe::new(query, &group.centre);
            group.members.read().unwrap().estimate(&probe, base, wanted, |score, page, slot| {
                if score > least {
                    best.push((score, slot, page));
                    if best.len() == keep * 4 {
                        best.select_nth_unstable_by(keep, |a, b| b.0.total_cmp(&a.0));
                        best.truncate(keep);
                        least = best.iter().map(|b| b.0).fold(f32::MAX, f32::min);
                    }
                }
            });
        }
        if best.len() > keep {
            best.select_nth_unstable_by(keep, |a, b| b.0.total_cmp(&a.0));
            best.truncate(keep);
        }
        best.into_iter().map(|(_, slot, page)| (slot, page)).collect()
    }
}

fn nearest_centre(v: &[f32], centres: &[Vec<f32>]) -> usize {
    let far = |c: &Vec<f32>| dot(c, c) - 2.0 * dot(c, v);
    (0..centres.len()).min_by(|a, b| far(&centres[*a]).total_cmp(&far(&centres[*b]))).unwrap()
}

/// Up to `count` centres (k-means), each an average of at least `CENTRE_LEAST` of the vectors in `sample`.
fn average_centres(sample: &[f32], width: usize, count: usize) -> Vec<Vec<f32>> {
    let vectors: Vec<&[f32]> = sample.chunks_exact(width).collect();
    let mut centres: Vec<Vec<f32>> = (0..count).map(|i| vectors[i * vectors.len() / count].to_vec()).collect();
    for round in 0.. {
        let mut sums = vec![(vec![0.0_f32; width], 0_usize); centres.len()];
        for v in &vectors {
            let (sum, n) = &mut sums[nearest_centre(v, &centres)];
            sum.iter_mut().zip(*v).for_each(|(s, x)| *s += x);
            *n += 1;
        }
        let most = sums.iter().map(|(_, n)| *n).max().unwrap();
        let least = CENTRE_LEAST.min(most);
        let before = centres.len();
        centres = sums.into_iter().filter(|(_, n)| *n >= least).map(|(sum, n)| sum.iter().map(|s| s / n as f32).collect()).collect();
        if round >= 8 && centres.len() == before {
            break;
        }
    }
    centres
}
