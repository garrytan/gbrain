//! A keyword file: some pages' words, written once and never changed.
//!
//! ```text
//! head | pages: number, text_lsn, first chunk | chunks: page, number, length | fences | terms by hash | postings
//! ```
//!
//! A term's postings are the chunks that hold it, 128 to a block, each block with what a search needs to skip it.

use crate::Pages;
use crate::files::{Dir, Handle, damaged, seal, u32_at, u64_at, unseal};
use gbrain_contract::crc32c;
use std::collections::{HashMap, HashSet};
use std::io;
use std::ops::Range;
use std::sync::Arc;

const MAGIC: &[u8; 8] = b"GBKEY002";
const HEAD: usize = 44;
const TERM: usize = 24;
const TERMS_IN_FENCE: usize = 128;
pub const BLOCK: usize = 128;

#[derive(Clone, Copy, Debug)]
pub struct Chunk {
    /// The place of its page in the table.
    pub page: u32,
    pub number: u32,
    pub length: u32,
}

/// Which pages and chunks a file or buffer holds.
#[derive(Default)]
pub struct Table {
    pub page: Vec<u32>,
    pub text_lsn: Vec<u64>,
    /// Each page's first chunk.
    pub first: Vec<u32>,
    pub chunks: Vec<Chunk>,
}

impl Table {
    pub fn add_page(&mut self, page: u32, text_lsn: u64) {
        self.page.push(page);
        self.text_lsn.push(text_lsn);
        self.first.push(self.chunks.len() as u32);
    }

    pub fn chunks_of(&self, place: usize) -> Range<u32> {
        self.first[place]..self.first.get(place + 1).map_or(self.chunks.len() as u32, |f| *f)
    }

    /// How many chunks a page has, and how many words.
    pub fn size(&self, place: usize) -> (u64, u64) {
        let chunks = &self.chunks[self.chunks_of(place).start as usize..self.chunks_of(place).end as usize];
        (chunks.len() as u64, chunks.iter().map(|c| u64::from(c.length)).sum())
    }
}

#[derive(Clone, Copy, Debug)]
struct Term {
    count: u32,
    /// Where the postings start, or the only chunk if `count` is 1.
    at: u32,
    /// How long the postings are, or how often the term occurs in the only chunk.
    len: u32,
    sum: u32,
}

#[derive(Clone, Copy, Debug)]
pub struct Block {
    pub last: u32,
    end: u32,
    pub most_often: u32,
    pub shortest: u32,
}

/// The chunks that hold one term.
#[derive(Default)]
pub struct Postings {
    pub count: u32,
    pub blocks: Vec<Block>,
    bytes: Vec<u8>,
}

fn put_number(out: &mut Vec<u8>, mut n: u64) {
    while n >= 0x80 {
        out.push(n as u8 | 0x80);
        n >>= 7;
    }
    out.push(n as u8);
}

fn take_number(bytes: &[u8], at: &mut usize) -> u64 {
    let (mut n, mut shift) = (0, 0);
    loop {
        let b = bytes[*at];
        *at += 1;
        n |= u64::from(b & 0x7F) << shift;
        if b < 0x80 {
            return n;
        }
        shift += 7;
    }
}

impl Postings {
    /// `list` holds chunks in rising order, each with how often the term occurs.
    pub fn new(list: &[(u32, u32)], chunks: &[Chunk]) -> Self {
        let (mut blocks, mut bytes, mut before) = (Vec::with_capacity(list.len().div_ceil(BLOCK)), Vec::with_capacity(list.len() * 2), u32::MAX);
        for some in list.chunks(BLOCK) {
            for (chunk, often) in some {
                put_number(&mut bytes, u64::from(chunk.wrapping_sub(before).wrapping_sub(1)) << 1 | u64::from(*often > 1));
                if *often > 1 {
                    put_number(&mut bytes, u64::from(*often));
                }
                before = *chunk;
            }
            blocks.push(Block {
                last: before,
                end: bytes.len() as u32,
                most_often: some.iter().map(|p| p.1).max().unwrap(),
                shortest: some.iter().map(|p| chunks[p.0 as usize].length).min().unwrap(),
            });
        }
        Self { count: list.len() as u32, blocks, bytes }
    }

    fn write(&self, out: &mut Vec<u8>) {
        for b in &self.blocks {
            [b.last, b.end, b.most_often, b.shortest].iter().for_each(|x| out.extend_from_slice(&x.to_le_bytes()));
        }
        out.extend_from_slice(&self.bytes);
    }

    fn read(count: u32, bytes: &[u8]) -> Self {
        let (heads, rest) = bytes.split_at((count as usize).div_ceil(BLOCK) * 16);
        let blocks = heads.as_chunks::<16>().0.iter().map(|b| Block { last: u32_at(b, 0), end: u32_at(b, 4), most_often: u32_at(b, 8), shortest: u32_at(b, 12) }).collect();
        Self { count, blocks, bytes: rest.to_vec() }
    }

    pub fn size(&self) -> usize {
        self.bytes.len() + self.blocks.len() * size_of::<Block>() + 96
    }

    /// The first block from `block` on that ends at or after `chunk`.
    pub fn after(&self, block: usize, chunk: u32) -> usize {
        let rest = &self.blocks[block.min(self.blocks.len())..];
        // Mostly this one or the next.
        let near = rest.iter().take(4).position(|b| b.last >= chunk);
        self.blocks.len() - rest.len() + near.unwrap_or_else(|| rest.partition_point(|b| b.last < chunk))
    }

    /// Reads one block and returns how many chunks it has.
    pub fn block(&self, block: usize, chunks: &mut [u32; BLOCK], often: &mut [u32; BLOCK]) -> usize {
        let (mut before, mut at) = if block == 0 { (u32::MAX, 0) } else { (self.blocks[block - 1].last, self.blocks[block - 1].end as usize) };
        let count = (self.count as usize - block * BLOCK).min(BLOCK);
        for i in 0..count {
            let n = take_number(&self.bytes, &mut at);
            before = before.wrapping_add((n >> 1) as u32).wrapping_add(1);
            chunks[i] = before;
            often[i] = if n & 1 == 1 { take_number(&self.bytes, &mut at) as u32 } else { 1 };
        }
        count
    }

    pub fn each(&self, mut visit: impl FnMut(u32, u32)) {
        let (mut chunks, mut often) = ([0; BLOCK], [0; BLOCK]);
        for b in 0..self.blocks.len() {
            let n = self.block(b, &mut chunks, &mut often);
            (0..n).for_each(|i| visit(chunks[i], often[i]));
        }
    }
}

/// A chunk's number, its length in words, and how often each word occurs.
pub type Counted = (u32, u32, Vec<(u64, u32)>);

/// Pages put since the last file was written.
#[derive(Default)]
pub struct Buffer {
    pub table: Table,
    pub terms: HashMap<u64, Vec<(u32, u32)>>,
}

impl Buffer {
    pub fn put(&mut self, page: u32, text_lsn: u64, chunks: &[Counted]) {
        self.table.add_page(page, text_lsn);
        for (number, length, words) in chunks {
            let chunk = self.table.chunks.len() as u32;
            self.table.chunks.push(Chunk { page: self.table.page.len() as u32 - 1, number: *number, length: *length });
            words.iter().for_each(|(hash, often)| self.terms.entry(*hash).or_default().push((chunk, *often)));
        }
    }

    /// A copy of the chunks that hold any of these words, and each word's postings among them.
    pub fn holding(&self, words: &[u64]) -> (Table, Vec<Arc<Postings>>) {
        let lists: Vec<&[(u32, u32)]> = words.iter().map(|hash| self.terms.get(hash).map_or(&[][..], |l| l)).collect();
        let mut old: Vec<u32> = lists.iter().flat_map(|l| l.iter().map(|p| p.0)).collect();
        old.sort_unstable();
        old.dedup();
        let mut table = Table::default();
        for chunk in &old {
            let c = self.table.chunks[*chunk as usize];
            table.add_page(self.table.page[c.page as usize], self.table.text_lsn[c.page as usize]);
            table.chunks.push(Chunk { page: table.page.len() as u32 - 1, ..c });
        }
        let new = |list: &[(u32, u32)]| {
            let list: Vec<_> = list.iter().map(|(chunk, often)| (old.binary_search(chunk).unwrap() as u32, *often)).collect();
            Arc::new(Postings::new(&list, &table.chunks))
        };
        let lists = lists.into_iter().map(new).collect();
        (table, lists)
    }

    pub fn forget(&mut self, pages: &HashSet<u32>) {
        let gone: Vec<bool> = self.table.page.iter().map(|p| pages.contains(p)).collect();
        if gone.contains(&true) {
            let chunks = &self.table.chunks;
            self.terms.retain(|_, list| {
                list.retain(|(chunk, _)| !gone[chunks[*chunk as usize].page as usize]);
                !list.is_empty()
            });
            self.table.text_lsn.iter_mut().zip(gone).filter(|(_, g)| *g).for_each(|(lsn, _)| *lsn = 0);
        }
    }
}

pub struct Segment {
    pub id: u64,
    pub table: Table,
    /// Every page with a word in the file, current or not.
    pub pages: Pages,
    pub bytes: u64,
    file: Handle,
    terms: usize,
    fences: Vec<(u64, u32)>,
    terms_at: u64,
    postings_at: u64,
}

pub fn name(id: u64) -> String {
    format!("words-{id:016x}")
}

/// The number in a keyword file's name, or `None` if it isn't the name of one.
pub fn id(file: &str) -> Option<u64> {
    let id = u64::from_str_radix(file.strip_prefix("words-")?, 16).ok()?;
    (name(id) == file).then_some(id)
}

impl Segment {
    pub fn read_ahead(&self) -> io::Result<()> {
        self.file.read_ahead()
    }

    pub fn open(dir: &Dir, id: u64) -> io::Result<Self> {
        let file = dir.file(&name(id))?;
        let bad = || damaged(format!("keyword file {id:x}"));
        let mut head = [0; HEAD];
        file.read_at(&mut head, 0)?;
        let h = unseal(&head).filter(|h| h[..8] == MAGIC[..] && u64_at(h, 8) == id).ok_or_else(bad)?;
        let [pages, chunks, terms] = [16, 20, 24].map(|at| u32_at(h, at) as usize);
        let (postings, sum) = (u64_at(h, 28), u32_at(h, 36));
        let fences = terms.div_ceil(TERMS_IN_FENCE);
        let tables = pages * 16 + chunks * 12 + fences * 12;
        let terms_at = (HEAD + tables) as u64;
        let postings_at = terms_at + (terms * TERM) as u64;
        if file.size()? != postings_at + postings {
            return Err(bad());
        }
        let mut b = vec![0; tables];
        file.read_at(&mut b, HEAD as u64)?;
        if crc32c(&b) != sum {
            return Err(bad());
        }
        let (p, rest) = b.split_at(pages * 16);
        let (c, f) = rest.split_at(chunks * 12);
        let p = p.as_chunks::<16>().0;
        let table = Table {
            page: p.iter().map(|b| u32_at(b, 0)).collect(),
            text_lsn: p.iter().map(|b| u64_at(b, 4)).collect(),
            first: p.iter().map(|b| u32_at(b, 12)).collect(),
            chunks: c.as_chunks::<12>().0.iter().map(|b| Chunk { page: u32_at(b, 0), number: u32_at(b, 4), length: u32_at(b, 8) }).collect(),
        };
        Ok(Self {
            id,
            pages: table.page.iter().copied().collect(),
            table,
            bytes: postings_at + postings,
            file,
            terms,
            fences: f.as_chunks::<12>().0.iter().map(|b| (u64_at(b, 0), u32_at(b, 8))).collect(),
            terms_at,
            postings_at,
        })
    }

    pub fn postings(&self, hash: u64) -> io::Result<Postings> {
        let Some(fence) = self.fences.partition_point(|f| f.0 <= hash).checked_sub(1) else { return Ok(Postings::default()) };
        let from = fence * TERMS_IN_FENCE;
        let mut b = [0; TERM * TERMS_IN_FENCE];
        let b = &mut b[..(self.terms - from).min(TERMS_IN_FENCE) * TERM];
        self.file.read_at(b, self.terms_at + (from * TERM) as u64)?;
        if crc32c(b) != self.fences[fence].1 {
            return Err(damaged(format!("terms of keyword file {:x}", self.id)));
        }
        let b = b.as_chunks::<TERM>().0;
        let Ok(i) = b.binary_search_by_key(&hash, |t| u64_at(t, 0)) else { return Ok(Postings::default()) };
        let term = Term { count: u32_at(&b[i], 8), at: u32_at(&b[i], 12), len: u32_at(&b[i], 16), sum: u32_at(&b[i], 20) };
        if term.count == 1 {
            return Ok(Postings::new(&[(term.at, term.len)], &self.table.chunks));
        }
        let mut bytes = vec![0; term.len as usize];
        self.file.read_at(&mut bytes, self.postings_at + u64::from(term.at))?;
        self.parse(term, &bytes)
    }

    fn parse(&self, term: Term, bytes: &[u8]) -> io::Result<Postings> {
        if crc32c(bytes) != term.sum {
            return Err(damaged(format!("postings of keyword file {:x}", self.id)));
        }
        Ok(Postings::read(term.count, bytes))
    }

    /// Every term and its postings, in order of hash.
    pub fn all(&self) -> io::Result<Vec<(u64, Postings)>> {
        let mut b = vec![0; (self.bytes - self.terms_at) as usize];
        self.file.read_at(&mut b, self.terms_at)?;
        let (terms, postings) = b.split_at(self.terms * TERM);
        let blocks = terms.chunks(TERM * TERMS_IN_FENCE);
        if blocks.zip(&self.fences).any(|(b, f)| crc32c(b) != f.1) {
            return Err(damaged(format!("terms of keyword file {:x}", self.id)));
        }
        let read = |t: &[u8; TERM]| {
            let term = Term { count: u32_at(t, 8), at: u32_at(t, 12), len: u32_at(t, 16), sum: u32_at(t, 20) };
            let postings = if term.count == 1 { Postings::new(&[(term.at, term.len)], &self.table.chunks) } else { self.parse(term, &postings[term.at as usize..][..term.len as usize])? };
            Ok((u64_at(t, 0), postings))
        };
        terms.as_chunks::<TERM>().0.iter().map(read).collect()
    }
}

/// What a new file is made from.
pub enum Input<'a> {
    Buffer(&'a Buffer),
    Segment(&'a Segment),
}

impl Input<'_> {
    fn table(&self) -> &Table {
        match self {
            Self::Buffer(b) => &b.table,
            Self::Segment(s) => &s.table,
        }
    }
}

/// Writes the current pages of `inputs` as new files of about `most` bytes. One reaches one and a half times that at the most, unless a single
/// page needs more. `current` says whether a page's version still counts.
/// `next_id` names the files. None is in use until the caller lists it.
pub fn write(dir: &Dir, inputs: &[Input], current: impl Fn(u32, u64) -> bool, most: u64, next_id: &mut u64) -> io::Result<Vec<Segment>> {
    // Every current page, and where its chunks are: input, place in its table.
    let mut pages: Vec<(u32, u32, u32)> = Vec::new();
    for (i, input) in inputs.iter().enumerate() {
        let t = input.table();
        pages.extend((0..t.page.len()).filter(|p| current(t.page[*p], t.text_lsn[*p])).map(|p| (t.page[p], i as u32, p as u32)));
    }
    pages.sort_unstable();
    let weigh = |(_, i, p): &(u32, u32, u32)| {
        let t = inputs[*i as usize].table();
        t.chunks_of(*p as usize).map(|c| u64::from(t.chunks[c as usize].length) + 12).sum::<u64>() + 16
    };
    let total: u64 = pages.iter().map(weigh).sum();
    let mut terms: Vec<Vec<(u64, Postings)>> = Vec::new();
    let mut size = 0;
    for input in inputs {
        match input {
            Input::Segment(s) => {
                size += s.bytes;
                terms.push(s.all()?);
            }
            Input::Buffer(b) => {
                let mut list: Vec<_> = b.terms.iter().map(|(h, l)| (*h, Postings::new(l, &b.table.chunks))).collect();
                list.sort_unstable_by_key(|t| t.0);
                size += (b.table.page.len() * 16 + b.table.chunks.len() * 12) as u64;
                size += list.iter().map(|t| t.1.bytes.len() as u64 + TERM as u64).sum::<u64>();
                terms.push(list);
            }
        }
    }
    let mut order: Vec<(u64, u32, u32)> = terms.iter().enumerate().flat_map(|(i, list)| list.iter().enumerate().map(move |(t, (h, _))| (*h, i as u32, t as u32))).collect();
    order.sort_unstable();

    // To the nearest number of files, or writing a full file again would leave two half full.
    let share = total.div_ceil(((size + most / 2) / most).max(1)).max(1);
    let (mut out, mut from) = (Vec::new(), 0);
    while from < pages.len() {
        let (mut to, mut weight) = (from, 0);
        while to < pages.len() && (weight < share || pages[to].0 == pages[to - 1].0) {
            weight += weigh(&pages[to]);
            to += 1;
        }
        *next_id += 1;
        write_one(dir, inputs, &terms, &order, &pages[from..to], *next_id)?;
        out.push(Segment::open(dir, *next_id)?);
        from = to;
    }
    Ok(out)
}

fn write_one(dir: &Dir, inputs: &[Input], terms: &[Vec<(u64, Postings)>], order: &[(u64, u32, u32)], pages: &[(u32, u32, u32)], id: u64) -> io::Result<()> {
    // Each input's chunks get new places, by page and number.
    let mut places: Vec<Vec<u32>> = inputs.iter().map(|i| vec![u32::MAX; i.table().chunks.len()]).collect();
    let mut table = Table::default();
    for same in pages.chunk_by(|a, b| a.0 == b.0) {
        table.add_page(same[0].0, inputs[same[0].1 as usize].table().text_lsn[same[0].2 as usize]);
        let mut chunks: Vec<(u32, u32, u32, u32)> = Vec::new();
        for (_, i, p) in same {
            let t = inputs[*i as usize].table();
            chunks.extend(t.chunks_of(*p as usize).map(|c| (t.chunks[c as usize].number, *i, c, t.chunks[c as usize].length)));
        }
        chunks.sort_unstable();
        for (number, i, c, length) in chunks {
            places[i as usize][c as usize] = table.chunks.len() as u32;
            table.chunks.push(Chunk { page: table.page.len() as u32 - 1, number, length });
        }
    }

    let (mut dictionary, mut postings, mut list) = (Vec::new(), Vec::new(), Vec::new());
    for same in order.chunk_by(|a, b| a.0 == b.0) {
        list.clear();
        for (_, i, t) in same {
            let place = &places[*i as usize];
            terms[*i as usize][*t as usize].1.each(|chunk, often| if place[chunk as usize] != u32::MAX { list.push((place[chunk as usize], often)) });
        }
        list.sort_unstable();
        let (at, len, sum) = match list[..] {
            [] => continue,
            [(chunk, often)] => (chunk, often, 0),
            _ => {
                let at = postings.len();
                Postings::new(&list, &table.chunks).write(&mut postings);
                (u32::try_from(at).map_err(io::Error::other)?, (postings.len() - at) as u32, crc32c(&postings[at..]))
            }
        };
        dictionary.extend_from_slice(&same[0].0.to_le_bytes());
        [list.len() as u32, at, len, sum].iter().for_each(|x| dictionary.extend_from_slice(&x.to_le_bytes()));
    }

    let mut tables = Vec::new();
    for ((page, lsn), first) in table.page.iter().zip(&table.text_lsn).zip(&table.first) {
        tables.extend_from_slice(&page.to_le_bytes());
        tables.extend_from_slice(&lsn.to_le_bytes());
        tables.extend_from_slice(&first.to_le_bytes());
    }
    for c in &table.chunks {
        [c.page, c.number, c.length].iter().for_each(|x| tables.extend_from_slice(&x.to_le_bytes()));
    }
    for block in dictionary.chunks(TERM * TERMS_IN_FENCE) {
        tables.extend_from_slice(&block[..8]);
        tables.extend_from_slice(&crc32c(block).to_le_bytes());
    }
    let mut bytes = MAGIC.to_vec();
    bytes.extend_from_slice(&id.to_le_bytes());
    [table.page.len(), table.chunks.len(), dictionary.len() / TERM].iter().for_each(|x| bytes.extend_from_slice(&(*x as u32).to_le_bytes()));
    bytes.extend_from_slice(&(postings.len() as u64).to_le_bytes());
    bytes.extend_from_slice(&crc32c(&tables).to_le_bytes());
    let mut bytes = seal(bytes);
    debug_assert_eq!(bytes.len(), HEAD);
    bytes.extend_from_slice(&tables);
    bytes.extend_from_slice(&dictionary);
    bytes.extend_from_slice(&postings);
    dir.remove(&name(id))?;
    let file = dir.file(&name(id))?;
    file.write_at(&bytes, 0)?;
    file.sync()
}
