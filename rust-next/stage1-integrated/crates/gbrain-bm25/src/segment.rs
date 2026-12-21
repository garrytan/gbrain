#![forbid(unsafe_code)]

use crate::tokenizer::tokenize_tf;
use gbrain_contract::{Lsn, crc32c};
use gbrain_meta_graph::EMB_QUARANTINED;
use roaring::RoaringBitmap;
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::fs::File;
use std::io::{self, Write};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

pub const BM25_SEG_MAGIC: &[u8; 8] = b"GBBM2503";
pub const BM25_SEG_MAGIC_V4: &[u8; 8] = b"GBBM2504";
const DICT_ENTRY_BYTES_V3: usize = 24;
const DICT_ENTRY_BYTES_V4: usize = 28;
pub const BLOCK_SIZE: usize = 128;
pub const BM25_K1: f64 = 1.2;
pub const BM25_B: f64 = 0.45;
pub const BM25_PLUS_DELTA: f64 = 0.5;
pub const CHUNK_META_BYTES: usize = 24;
pub const HEADER_BYTES: usize = 120;
const PAGE_SIZE: usize = 4096;
const CACHE_SHARDS: usize = 64;
const MAX_PAGES_PER_SHARD: usize = 128; // 64 * 128 * 4 KiB = 32 MiB cap

/// Pure-safe cooperative token-bucket I/O rate limiter for background Tier-2 compaction.
pub struct IoRateLimiter {
    bytes_per_sec: u64,
    start: Instant,
    bytes_done: u64,
    since_check: u64,
}

impl IoRateLimiter {
    pub fn new(bytes_per_sec: u64) -> Self {
        Self {
            bytes_per_sec,
            start: Instant::now(),
            bytes_done: 0,
            since_check: 0,
        }
    }

    /// Accounts `bytes` of read/write I/O, sleeping in bounded slices if over budget.
    /// Returns `false` immediately if `cancel` is set.
    pub fn consume(&mut self, bytes: u64, cancel: &AtomicBool) -> bool {
        if cancel.load(Ordering::Relaxed) {
            return false;
        }
        if self.bytes_per_sec == 0 {
            return true;
        }
        if self.since_check >= 64 * 1024 {
            std::thread::yield_now();
        }
        self.bytes_done = self.bytes_done.saturating_add(bytes);
        self.since_check = self.since_check.saturating_add(bytes);
        if self.since_check < 131_072 {
            return true;
        }
        self.since_check = 0;
        let target_us =
            (u128::from(self.bytes_done) * 1_000_000) / u128::from(self.bytes_per_sec.max(1));
        let elapsed_us = self.start.elapsed().as_micros();
        if target_us > elapsed_us + 1_000 {
            let mut rem_us = (target_us - elapsed_us) as u64;
            while rem_us > 0 {
                if cancel.load(Ordering::Relaxed) {
                    return false;
                }
                let sl = rem_us.min(10_000);
                std::thread::sleep(Duration::from_micros(sl));
                rem_us -= sl;
            }
        } else {
            std::thread::yield_now();
        }
        !cancel.load(Ordering::Relaxed)
    }
}

#[derive(Debug, Clone)]
pub struct Bm25ChunkInput {
    pub chunk_id: u64,
    pub dense_slot: u32,
    pub section_id: u16,
    pub emb_state: u8,
    pub is_public_at_build: bool,
    pub text: String,
    /// Optional pre-tokenized `(doc_len, sorted (term_hash, tf))` to speed bulk compaction.
    pub pre_tokens: Option<(u32, Vec<(u64, u16)>)>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ChunkMetaDisk {
    pub chunk_id: u64,
    pub dense_slot: u32,
    pub doc_len: u32,
    pub section_id: u16,
    pub emb_state: u8,
    pub is_public_at_build: u8,
    pub flags: u32,
}

impl ChunkMetaDisk {
    pub fn encode(self) -> [u8; CHUNK_META_BYTES] {
        let mut b = [0_u8; CHUNK_META_BYTES];
        b[0..8].copy_from_slice(&self.chunk_id.to_le_bytes());
        b[8..12].copy_from_slice(&self.dense_slot.to_le_bytes());
        b[12..16].copy_from_slice(&self.doc_len.to_le_bytes());
        b[16..18].copy_from_slice(&self.section_id.to_le_bytes());
        b[18] = self.emb_state;
        b[19] = self.is_public_at_build;
        b[20..24].copy_from_slice(&self.flags.to_le_bytes());
        b
    }

    pub fn decode(b: &[u8; CHUNK_META_BYTES]) -> Self {
        Self {
            chunk_id: u64::from_le_bytes(b[0..8].try_into().unwrap()),
            dense_slot: u32::from_le_bytes(b[8..12].try_into().unwrap()),
            doc_len: u32::from_le_bytes(b[12..16].try_into().unwrap()),
            section_id: u16::from_le_bytes([b[16], b[17]]),
            emb_state: b[18],
            is_public_at_build: b[19],
            flags: u32::from_le_bytes(b[20..24].try_into().unwrap()),
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct SegmentHeader {
    pub format_v4: bool,
    pub seg_gen: u64,
    pub min_lsn: Lsn,
    pub max_lsn: Lsn,
    pub doc_count: u32,
    pub public_doc_count: u32,
    pub total_doc_len: u64,
    pub public_total_doc_len: u64,
    pub dict_off: u64,
    pub dict_cap: u64,
    pub chunk_meta_off: u64,
    pub chunk_meta_len: u64,
    pub fwd_index_off: u64,
    pub fwd_index_count: u32,
    pub fwd_data_off: u64,
    pub slots_bm_off: u64,
    pub slots_bm_len: u32,
    pub pub_slots_bm_off: u64,
    pub pub_slots_bm_len: u32,
}

impl SegmentHeader {
    pub fn dict_entry_stride(&self) -> usize {
        if self.format_v4 {
            DICT_ENTRY_BYTES_V4
        } else {
            DICT_ENTRY_BYTES_V3
        }
    }

    pub fn encode(self) -> [u8; HEADER_BYTES] {
        let mut b = [0_u8; HEADER_BYTES];
        let magic = if self.format_v4 {
            BM25_SEG_MAGIC_V4
        } else {
            BM25_SEG_MAGIC
        };
        b[0..8].copy_from_slice(magic);
        b[8..16].copy_from_slice(&self.seg_gen.to_le_bytes());
        b[16..24].copy_from_slice(&self.min_lsn.get().to_le_bytes());
        b[24..32].copy_from_slice(&self.max_lsn.get().to_le_bytes());
        b[32..36].copy_from_slice(&self.doc_count.to_le_bytes());
        b[36..40].copy_from_slice(&self.public_doc_count.to_le_bytes());
        b[40..48].copy_from_slice(&self.total_doc_len.to_le_bytes());
        b[48..56].copy_from_slice(&self.public_total_doc_len.to_le_bytes());
        b[56..64].copy_from_slice(&self.dict_off.to_le_bytes());
        b[64..72].copy_from_slice(&self.dict_cap.to_le_bytes());
        b[72..80].copy_from_slice(&self.chunk_meta_off.to_le_bytes());
        b[80..88].copy_from_slice(&self.chunk_meta_len.to_le_bytes());
        b[88..96].copy_from_slice(&self.fwd_index_off.to_le_bytes());
        b[96..100].copy_from_slice(&self.fwd_index_count.to_le_bytes());
        b[100..108].copy_from_slice(&self.fwd_data_off.to_le_bytes());
        b[108..112].copy_from_slice(&self.slots_bm_len.to_le_bytes());
        let tail_word = if self.format_v4 {
            self.pub_slots_bm_len
        } else {
            self.slots_bm_off as u32
        };
        b[112..116].copy_from_slice(&tail_word.to_le_bytes());
        let crc = crc32c(&b[0..116]);
        b[116..120].copy_from_slice(&crc.to_le_bytes());
        b
    }

    pub fn decode(b: &[u8; HEADER_BYTES], file_len: u64) -> io::Result<Self> {
        let format_v4 = if &b[0..8] == BM25_SEG_MAGIC_V4 {
            true
        } else if &b[0..8] == BM25_SEG_MAGIC {
            false
        } else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "bad GBBM2503/GBBM2504 magic",
            ));
        };
        let crc = u32::from_le_bytes(b[116..120].try_into().unwrap());
        if crc != crc32c(&b[0..116]) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "GBBM2503/GBBM2504 header CRC mismatch",
            ));
        }
        let slots_bm_len = u32::from_le_bytes(b[108..112].try_into().unwrap());
        let pub_slots_bm_len = if format_v4 {
            u32::from_le_bytes(b[112..116].try_into().unwrap())
        } else {
            0
        };
        let total_tail = u64::from(slots_bm_len) + u64::from(pub_slots_bm_len);
        if total_tail > file_len.saturating_sub(HEADER_BYTES as u64) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "BM25 segment trailing bitmap lengths exceed file size",
            ));
        }
        let pub_slots_bm_off = file_len - u64::from(pub_slots_bm_len);
        let slots_bm_off = pub_slots_bm_off - u64::from(slots_bm_len);
        Ok(Self {
            format_v4,
            seg_gen: u64::from_le_bytes(b[8..16].try_into().unwrap()),
            min_lsn: Lsn(u64::from_le_bytes(b[16..24].try_into().unwrap())),
            max_lsn: Lsn(u64::from_le_bytes(b[24..32].try_into().unwrap())),
            doc_count: u32::from_le_bytes(b[32..36].try_into().unwrap()),
            public_doc_count: u32::from_le_bytes(b[36..40].try_into().unwrap()),
            total_doc_len: u64::from_le_bytes(b[40..48].try_into().unwrap()),
            public_total_doc_len: u64::from_le_bytes(b[48..56].try_into().unwrap()),
            dict_off: u64::from_le_bytes(b[56..64].try_into().unwrap()),
            dict_cap: u64::from_le_bytes(b[64..72].try_into().unwrap()),
            chunk_meta_off: u64::from_le_bytes(b[72..80].try_into().unwrap()),
            chunk_meta_len: u64::from_le_bytes(b[80..88].try_into().unwrap()),
            fwd_index_off: u64::from_le_bytes(b[88..96].try_into().unwrap()),
            fwd_index_count: u32::from_le_bytes(b[96..100].try_into().unwrap()),
            fwd_data_off: u64::from_le_bytes(b[100..108].try_into().unwrap()),
            slots_bm_off,
            slots_bm_len,
            pub_slots_bm_off,
            pub_slots_bm_len,
        })
    }
}

#[derive(Debug, Clone, Copy)]
pub struct DictEntry {
    pub postings_off: u64,
    pub postings_len: u32,
    pub df: u32,
    pub public_df: Option<u32>,
}

#[derive(Debug, Clone, Copy)]
pub struct WandBlockMeta {
    pub max_doc_id: u32,
    pub min_dl: u16,
    pub max_tf: u16,
    pub count: u16,
    /// Maximum `doc_len` in this block (stored in bytes 10..12; 0 on legacy segments).
    /// When `max_dl > 0 && min_dl == max_dl`, every doc in the block has exact length `min_dl`.
    pub max_dl: u16,
    pub data_off: u32,
    pub data_len: u32,
}

/// Cached parsed posting list with precomputed segment-avgdl WAND block/suffix upper bounds!
pub struct ParsedPostingBlob {
    pub blob: Vec<u8>,
    pub blocks: Vec<WandBlockMeta>,
    pub data_start: usize,
    pub seg_avgdl: f64,
    pub norm_block_ubs: Vec<f64>,
    pub norm_suffix_ubs: Vec<f64>,
}

#[derive(Debug, Clone)]
pub struct ForwardChunkRec {
    pub chunk_id: u64,
    pub dense_slot: u32,
    pub doc_len: u32,
    pub section_id: u16,
    pub emb_state: u8,
    pub is_public_at_build: bool,
    pub terms: Vec<(u64, u16)>,
}

/// 64-shard bounded 4 KiB page cache (`FileExt::read_at` executes OUTSIDE shard locks!).
struct ShardedPageCache {
    shards: Vec<RwLock<HashMap<u64, Arc<Vec<u8>>>>>,
    hits: AtomicU64,
    misses: AtomicU64,
}

impl ShardedPageCache {
    fn new() -> Self {
        let mut shards = Vec::with_capacity(CACHE_SHARDS);
        for _ in 0..CACHE_SHARDS {
            shards.push(RwLock::new(HashMap::new()));
        }
        Self {
            shards,
            hits: AtomicU64::new(0),
            misses: AtomicU64::new(0),
        }
    }

    fn read_page(&self, file: &File, file_len: u64, page_idx: u64) -> io::Result<Arc<Vec<u8>>> {
        let shard = (page_idx as usize) & (CACHE_SHARDS - 1);
        if let Some(p) = self.shards[shard].read().unwrap().get(&page_idx) {
            self.hits.fetch_add(1, Ordering::Relaxed);
            return Ok(Arc::clone(p));
        }
        self.misses.fetch_add(1, Ordering::Relaxed);
        let off = page_idx * PAGE_SIZE as u64;
        let to_read = (file_len.saturating_sub(off) as usize).min(PAGE_SIZE);
        let mut buf = vec![0_u8; to_read];
        if to_read > 0 {
            file.read_exact_at(&mut buf, off)?;
        }
        let arc = Arc::new(buf);
        let mut w = self.shards[shard].write().unwrap();
        if w.len() >= MAX_PAGES_PER_SHARD {
            let mut keep = true;
            w.retain(|_, _| {
                keep = !keep;
                keep
            });
        }
        w.insert(page_idx, Arc::clone(&arc));
        Ok(arc)
    }
}

#[inline]
fn write_varint(buf: &mut Vec<u8>, mut v: u32) {
    while v >= 0x80 {
        buf.push(((v as u8) & 0x7F) | 0x80);
        v >>= 7;
    }
    buf.push(v as u8);
}

#[inline]
pub fn decode_varint(data: &[u8], pos: &mut usize) -> u32 {
    let mut res: u32 = 0;
    let mut shift = 0_u32;
    while *pos < data.len() && shift < 32 {
        let b = data[*pos];
        *pos += 1;
        res |= u32::from(b & 0x7F).wrapping_shl(shift);
        if (b & 0x80) == 0 {
            break;
        }
        shift += 7;
    }
    res
}

const MAX_POSTING_CACHE_BYTES: usize = 160 * 1024 * 1024;
const MAX_DICT_CACHE_ENTRIES: usize = 16_384;

/// Demand-paged immutable `GBBM2503` LSM segment.
/// Zero full-dictionary load on `open()`; probes open-addressed hash table on disk via `FileExt::read_at`.
pub struct Bm25Segment {
    pub path: PathBuf,
    pub header: SegmentHeader,
    file: File,
    file_len: u64,
    page_cache: ShardedPageCache,
    /// Lazily populated bounded warm dict cache (0 B at cold open, <= 16,384 hot terms).
    dict_cache: RwLock<HashMap<u64, Option<DictEntry>>>,
    /// Lazily populated bounded warm parsed posting blob cache (0 B at cold open, <= 48 MiB).
    #[allow(clippy::type_complexity)]
    posting_cache: RwLock<(usize, HashMap<u64, Arc<ParsedPostingBlob>>)>,
    /// Roaring bitmap of all `dense_slot`s present in this segment (compact ~10-50 KiB).
    pub present_slots: RoaringBitmap,
    /// Roaring bitmap of `dense_slot`s built with `is_public_at_build == true` (`Some` on GBBM2504).
    pub public_slots: Option<RoaringBitmap>,
    /// Per-slot `(chunk_count, public_chunk_count, total_dl, public_dl)` summary for O(1) dead-stat subtraction.
    #[allow(clippy::type_complexity)]
    pub slot_stats: RwLock<HashMap<u32, (u32, u32, u64, u64)>>,
}

struct FwdIndexStream<'a> {
    file: &'a File,
    base_off: u64,
    total_entries: u32,
    next_idx: u32,
    buf: Vec<u8>,
    buf_pos: usize,
    buf_entries: usize,
    live_slots: &'a RoaringBitmap,
}

impl<'a> FwdIndexStream<'a> {
    fn new(seg: &'a Bm25Segment, live_slots: &'a RoaringBitmap) -> Self {
        Self {
            file: &seg.file,
            base_off: seg.header.fwd_index_off,
            total_entries: seg.header.fwd_index_count,
            next_idx: 0,
            buf: Vec::with_capacity(4096 * 12),
            buf_pos: 0,
            buf_entries: 0,
            live_slots,
        }
    }

    fn next_live(&mut self, limiter: &mut IoRateLimiter, cancel: &AtomicBool) -> io::Result<Option<(u32, u32, u32)>> {
        loop {
            if self.buf_pos >= self.buf_entries {
                if self.next_idx >= self.total_entries {
                    return Ok(None);
                }
                let batch = (self.total_entries - self.next_idx).min(4096) as usize;
                let byte_len = batch * 12;
                self.buf.resize(byte_len, 0);
                let off = self.base_off + u64::from(self.next_idx) * 12;
                self.file.read_exact_at(&mut self.buf, off)?;
                if !limiter.consume(byte_len as u64, cancel) {
                    return Err(io::Error::new(io::ErrorKind::Interrupted, "compaction_cancelled"));
                }
                self.next_idx += batch as u32;
                self.buf_pos = 0;
                self.buf_entries = batch;
            }
            let o = self.buf_pos * 12;
            self.buf_pos += 1;
            let slot = u32::from_le_bytes(self.buf[o..o + 4].try_into().unwrap());
            if !self.live_slots.contains(slot) {
                continue;
            }
            let roff = u32::from_le_bytes(self.buf[o + 4..o + 8].try_into().unwrap());
            let rlen = u32::from_le_bytes(self.buf[o + 8..o + 12].try_into().unwrap());
            return Ok(Some((slot, roff, rlen)));
        }
    }
}

fn encode_posting_blob(
    plist: &[(u32, u16, u16)],
    posting_blob: &mut Vec<u8>,
    block_hdrs: &mut Vec<WandBlockMeta>,
    block_data: &mut Vec<u8>,
) {
    posting_blob.clear();
    block_hdrs.clear();
    block_data.clear();

    let num_blocks = plist.len().div_ceil(BLOCK_SIZE);
    posting_blob.extend_from_slice(&(num_blocks as u32).to_le_bytes());

    for blk in plist.chunks(BLOCK_SIZE) {
        let data_off = block_data.len() as u32;
        let mut prev_doc: u32 = 0;
        let mut max_tf: u16 = 0;
        let mut min_dl: u16 = u16::MAX;
        let mut max_dl: u16 = 0;
        for &(doc_id, tf, dl16) in blk {
            write_varint(block_data, doc_id - prev_doc);
            write_varint(block_data, u32::from(tf));
            prev_doc = doc_id;
            if tf > max_tf {
                max_tf = tf;
            }
            if dl16 < min_dl {
                min_dl = dl16;
            }
            if dl16 > max_dl {
                max_dl = dl16;
            }
        }
        let data_len = (block_data.len() as u32) - data_off;
        let max_doc_id = blk.last().unwrap().0;
        block_hdrs.push(WandBlockMeta {
            max_doc_id,
            min_dl,
            max_tf,
            count: blk.len() as u16,
            max_dl,
            data_off,
            data_len,
        });
    }

    for bh in block_hdrs.iter() {
        posting_blob.extend_from_slice(&bh.max_doc_id.to_le_bytes());
        posting_blob.extend_from_slice(&bh.min_dl.to_le_bytes());
        posting_blob.extend_from_slice(&bh.max_tf.to_le_bytes());
        posting_blob.extend_from_slice(&bh.count.to_le_bytes());
        posting_blob.extend_from_slice(&bh.max_dl.to_le_bytes());
        posting_blob.extend_from_slice(&bh.data_off.to_le_bytes());
        posting_blob.extend_from_slice(&bh.data_len.to_le_bytes());
    }
    posting_blob.extend_from_slice(block_data);
}

impl Bm25Segment {
    /// Builds an immutable `GBBM2503` segment with **length-ordered DocIDs** (`doc_len asc`)
    /// so Block-Max WAND clusters short high-impact chunks in early blocks.
    pub fn build_to_path(
        path: &Path,
        seg_gen: u64,
        min_lsn: Lsn,
        max_lsn: Lsn,
        inputs: &[Bm25ChunkInput],
    ) -> io::Result<SegmentHeader> {
        #[allow(clippy::type_complexity)]
        let mut docs: Vec<(u64, u32, u16, u8, bool, u32, Vec<(u64, u16)>)> =
            Vec::with_capacity(inputs.len());
        for inp in inputs {
            if inp.emb_state == EMB_QUARANTINED {
                continue;
            }
            let (dl, toks) = match &inp.pre_tokens {
                Some((d, t)) => (*d, t.clone()),
                None => tokenize_tf(&inp.text),
            };
            docs.push((
                inp.chunk_id,
                inp.dense_slot,
                inp.section_id,
                inp.emb_state,
                inp.is_public_at_build,
                dl.max(1),
                toks,
            ));
        }

        // Sort DocIDs by (doc_len asc, chunk_id asc) so Block-Max WAND skips tail blocks!
        docs.sort_unstable_by(|a, b| a.5.cmp(&b.5).then_with(|| a.0.cmp(&b.0)));

        let doc_count = docs.len() as u32;
        let mut public_doc_count: u32 = 0;
        let mut total_doc_len: u64 = 0;
        let mut public_total_doc_len: u64 = 0;
        let mut present_slots = RoaringBitmap::new();
        let mut public_slots = RoaringBitmap::new();

        #[allow(clippy::type_complexity)]
        let mut inverted: HashMap<u64, (u32, Vec<(u32, u16, u16)>)> = HashMap::new();
        let mut fwd_by_slot: HashMap<u32, Vec<usize>> = HashMap::new();
        let mut chunk_meta_bytes = Vec::with_capacity(docs.len() * CHUNK_META_BYTES);

        for (doc_id, (chunk_id, dense_slot, section_id, emb_state, is_pub, dl, toks)) in
            docs.iter().enumerate()
        {
            present_slots.insert(*dense_slot);
            total_doc_len += u64::from(*dl);
            if *is_pub {
                public_slots.insert(*dense_slot);
                public_doc_count += 1;
                public_total_doc_len += u64::from(*dl);
            }
            let cm = ChunkMetaDisk {
                chunk_id: *chunk_id,
                dense_slot: *dense_slot,
                doc_len: *dl,
                section_id: *section_id,
                emb_state: *emb_state,
                is_public_at_build: u8::from(*is_pub),
                flags: 0,
            };
            chunk_meta_bytes.extend_from_slice(&cm.encode());
            fwd_by_slot.entry(*dense_slot).or_default().push(doc_id);
            let dl16 = (*dl).min(u32::from(u16::MAX)) as u16;
            let pub_inc = u32::from(*is_pub);
            for &(th, tf) in toks {
                let entry = inverted.entry(th).or_insert_with(|| (0, Vec::new()));
                entry.0 += pub_inc;
                entry.1.push((doc_id as u32, tf, dl16));
            }
        }

        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut out = io::BufWriter::with_capacity(256 * 1024, File::create(path)?);
        out.write_all(&[0_u8; HEADER_BYTES])?;
        let mut cur_off = HEADER_BYTES as u64;

        let chunk_meta_off = cur_off;
        out.write_all(&chunk_meta_bytes)?;
        let chunk_meta_len = chunk_meta_bytes.len() as u64;
        cur_off += chunk_meta_len;

        let dict_cap = ((inverted.len() as u64).max(16) * 2).next_power_of_two();
        let mut dict_buf = vec![0_u8; (dict_cap as usize) * DICT_ENTRY_BYTES_V4];
        let dict_mask = (dict_cap - 1) as usize;

        let mut posting_blob = Vec::with_capacity(4096);
        let mut block_hdrs = Vec::with_capacity(64);
        let mut block_data = Vec::with_capacity(4096);

        for (th, (pub_df, plist)) in inverted {
            let df = plist.len() as u32;
            encode_posting_blob(&plist, &mut posting_blob, &mut block_hdrs, &mut block_data);

            let p_off = cur_off;
            let p_len = posting_blob.len() as u32;
            out.write_all(&posting_blob)?;
            cur_off += u64::from(p_len);

            let mut idx = (th as usize) & dict_mask;
            loop {
                let o = idx * DICT_ENTRY_BYTES_V4;
                let ex = u64::from_le_bytes(dict_buf[o..o + 8].try_into().unwrap());
                if ex == 0 {
                    dict_buf[o..o + 8].copy_from_slice(&th.to_le_bytes());
                    dict_buf[o + 8..o + 16].copy_from_slice(&p_off.to_le_bytes());
                    dict_buf[o + 16..o + 20].copy_from_slice(&p_len.to_le_bytes());
                    dict_buf[o + 20..o + 24].copy_from_slice(&df.to_le_bytes());
                    dict_buf[o + 24..o + 28].copy_from_slice(&pub_df.to_le_bytes());
                    break;
                }
                idx = (idx + 1) & dict_mask;
            }
        }

        let dict_off = cur_off;
        out.write_all(&dict_buf)?;
        cur_off += dict_buf.len() as u64;

        let mut sorted_slots: Vec<u32> = fwd_by_slot.keys().copied().collect();
        sorted_slots.sort_unstable();
        let mut fwd_index_buf = Vec::with_capacity(sorted_slots.len() * 12);
        let mut fwd_data_buf = Vec::with_capacity(docs.len() * 64);

        for slot in &sorted_slots {
            let doc_ids = &fwd_by_slot[slot];
            let rec_off = u32::try_from(fwd_data_buf.len())
                .map_err(|_| io::Error::other("fwd_data exceeded 4 GiB offset limit"))?;
            let n_chunks_u16 = u16::try_from(doc_ids.len()).map_err(|_| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!(
                        "slot {slot} chunk count {} exceeds u16::MAX ({})",
                        doc_ids.len(),
                        u16::MAX
                    ),
                )
            })?;
            fwd_data_buf.extend_from_slice(&n_chunks_u16.to_le_bytes());
            for &did in doc_ids {
                let (cid, ds, sid, est, is_pub, dl, toks) = &docs[did];
                let n_terms_u16 = u16::try_from(toks.len()).map_err(|_| {
                    io::Error::new(
                        io::ErrorKind::InvalidInput,
                        format!(
                            "chunk {cid} (slot {ds}) unique term count {} exceeds u16::MAX ({})",
                            toks.len(),
                            u16::MAX
                        ),
                    )
                })?;
                fwd_data_buf.extend_from_slice(&cid.to_le_bytes());
                fwd_data_buf.extend_from_slice(&ds.to_le_bytes());
                fwd_data_buf.extend_from_slice(&dl.to_le_bytes());
                fwd_data_buf.extend_from_slice(&sid.to_le_bytes());
                fwd_data_buf.push(*est);
                fwd_data_buf.push(u8::from(*is_pub));
                fwd_data_buf.extend_from_slice(&n_terms_u16.to_le_bytes());
                for &(th, tf) in toks {
                    fwd_data_buf.extend_from_slice(&th.to_le_bytes());
                    fwd_data_buf.extend_from_slice(&tf.to_le_bytes());
                }
            }
            let rec_len = (fwd_data_buf.len() as u32) - rec_off;
            fwd_index_buf.extend_from_slice(&slot.to_le_bytes());
            fwd_index_buf.extend_from_slice(&rec_off.to_le_bytes());
            fwd_index_buf.extend_from_slice(&rec_len.to_le_bytes());
        }

        let fwd_index_off = cur_off;
        let fwd_index_count = sorted_slots.len() as u32;
        out.write_all(&fwd_index_buf)?;
        cur_off += fwd_index_buf.len() as u64;

        let fwd_data_off = cur_off;
        out.write_all(&fwd_data_buf)?;
        cur_off += fwd_data_buf.len() as u64;

        let slots_bm_off = cur_off;
        let mut bm_bytes = Vec::with_capacity(present_slots.serialized_size());
        present_slots.serialize_into(&mut bm_bytes)?;
        let slots_bm_len = bm_bytes.len() as u32;
        out.write_all(&bm_bytes)?;
        cur_off += u64::from(slots_bm_len);

        let pub_slots_bm_off = cur_off;
        let mut pub_bm_bytes = Vec::with_capacity(public_slots.serialized_size());
        public_slots.serialize_into(&mut pub_bm_bytes)?;
        let pub_slots_bm_len = pub_bm_bytes.len() as u32;
        out.write_all(&pub_bm_bytes)?;
        out.flush()?;
        let file = out.into_inner()?;

        let hdr = SegmentHeader {
            format_v4: true,
            seg_gen,
            min_lsn,
            max_lsn,
            doc_count,
            public_doc_count,
            total_doc_len,
            public_total_doc_len,
            dict_off,
            dict_cap,
            chunk_meta_off,
            chunk_meta_len,
            fwd_index_off,
            fwd_index_count,
            fwd_data_off,
            slots_bm_off,
            slots_bm_len,
            pub_slots_bm_off,
            pub_slots_bm_len,
        };
        file.write_all_at(&hdr.encode(), 0)?;
        Ok(hdr)
    }

    /// True streaming bounded-RAM Tier-2 compaction merging `sources` (oldest -> newest) plus
    /// optional `extra_l0` chunks into ONE compact, doc-length-ordered `GBBM2503` Block-Max WAND
    /// base segment with cooperative cancellation and token-bucket I/O rate limiting!
    ///
    /// Peak RAM stays bounded (~100-140 MiB even for 1M pages / 2.3M chunks) because neither
    /// full posting tables nor full forward chunk records are ever materialized in RAM at once.
    ///
    /// Returns `Ok(None)` if cancelled or if zero surviving docs remain (leaving no stray temp file).
    #[allow(clippy::too_many_arguments)]
    pub fn merge_streaming_to_path(
        path: &Path,
        seg_gen: u64,
        min_lsn: Lsn,
        max_lsn: Lsn,
        sources: &[Arc<Bm25Segment>],
        extra_l0: &[Bm25ChunkInput],
        dead_slots: &RoaringBitmap,
        cancel: &AtomicBool,
        io_rate_limit_bps: u64,
    ) -> io::Result<Option<SegmentHeader>> {
        Self::merge_streaming_to_path_with_visibility(
            path,
            seg_gen,
            min_lsn,
            max_lsn,
            sources,
            extra_l0,
            dead_slots,
            None,
            cancel,
            io_rate_limit_bps,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn merge_streaming_to_path_with_visibility(
        path: &Path,
        seg_gen: u64,
        min_lsn: Lsn,
        max_lsn: Lsn,
        sources: &[Arc<Bm25Segment>],
        extra_l0: &[Bm25ChunkInput],
        dead_slots: &RoaringBitmap,
        public_pages_override: Option<&RoaringBitmap>,
        cancel: &AtomicBool,
        io_rate_limit_bps: u64,
    ) -> io::Result<Option<SegmentHeader>> {
        let mut limiter = IoRateLimiter::new(io_rate_limit_bps);
        if cancel.load(Ordering::Relaxed) {
            return Ok(None);
        }

        // Pre-tokenize non-quarantined L0 chunks & record their dense_slots (newest wins!)
        #[allow(clippy::type_complexity)]
        let mut l0_docs: Vec<(u64, u32, u16, u8, bool, u32, Vec<(u64, u16)>)> =
            Vec::with_capacity(extra_l0.len());
        let mut l0_slots = RoaringBitmap::new();
        for inp in extra_l0 {
            if inp.emb_state == EMB_QUARANTINED {
                continue;
            }
            let (dl, toks) = match &inp.pre_tokens {
                Some((d, t)) => (*d, t.clone()),
                None => tokenize_tf(&inp.text),
            };
            l0_slots.insert(inp.dense_slot);
            l0_docs.push((
                inp.chunk_id,
                inp.dense_slot,
                inp.section_id,
                inp.emb_state,
                inp.is_public_at_build,
                dl.max(1),
                toks,
            ));
        }

        // Compute disjoint per-source live_slots bitmaps (newest source wins per dense_slot!)
        let mut shadowed_above = dead_slots.clone();
        shadowed_above |= &l0_slots;
        let mut seg_live_slots: Vec<RoaringBitmap> = vec![RoaringBitmap::new(); sources.len()];
        for si in (0..sources.len()).rev() {
            let mut live = sources[si].present_slots.clone();
            live -= &shadowed_above;
            shadowed_above |= &sources[si].present_slots;
            seg_live_slots[si] = live;
        }
        drop(shadowed_above);

        // --- PASS 1: Stream ChunkMetaDisk from all sources + L0, length-order into new_doc_id ---
        #[derive(Clone, Copy)]
        struct SurvivingMeta {
            cm: ChunkMetaDisk,
            src_seg: u16, // u16::MAX => extra_l0
            old_doc_id: u32,
        }

        let est_docs: usize = sources
            .iter()
            .map(|s| s.header.doc_count as usize)
            .sum::<usize>()
            + l0_docs.len();
        let mut surviving: Vec<SurvivingMeta> = Vec::with_capacity(est_docs);

        let mut cm_read_buf = vec![0_u8; 4096 * CHUNK_META_BYTES];
        for (si, seg) in sources.iter().enumerate() {
            if seg_live_slots[si].is_empty() || seg.header.doc_count == 0 {
                continue;
            }
            let total = seg.header.doc_count as usize;
            let mut done = 0_usize;
            while done < total {
                let batch = (total - done).min(4096);
                let byte_len = batch * CHUNK_META_BYTES;
                seg.file.read_exact_at(
                    &mut cm_read_buf[..byte_len],
                    seg.header.chunk_meta_off + (done as u64) * (CHUNK_META_BYTES as u64),
                )?;
                if !limiter.consume(byte_len as u64, cancel) {
                    return Ok(None);
                }
                for j in 0..batch {
                    let o = j * CHUNK_META_BYTES;
                    let arr: [u8; CHUNK_META_BYTES] =
                        cm_read_buf[o..o + CHUNK_META_BYTES].try_into().unwrap();
                    let mut cm = ChunkMetaDisk::decode(&arr);
                    if cm.emb_state == EMB_QUARANTINED {
                        continue;
                    }
                    if !seg_live_slots[si].contains(cm.dense_slot) {
                        continue;
                    }
                    if let Some(pub_bm) = public_pages_override {
                        cm.is_public_at_build = u8::from(pub_bm.contains(cm.dense_slot));
                    }
                    surviving.push(SurvivingMeta {
                        cm,
                        src_seg: si as u16,
                        old_doc_id: (done + j) as u32,
                    });
                }
                done += batch;
            }
        }
        drop(cm_read_buf);

        for (li, (cid, ds, sid, est, is_pub, dl, _)) in l0_docs.iter().enumerate() {
            let eff_pub = public_pages_override.map_or(*is_pub, |pub_bm| pub_bm.contains(*ds));
            surviving.push(SurvivingMeta {
                cm: ChunkMetaDisk {
                    chunk_id: *cid,
                    dense_slot: *ds,
                    doc_len: *dl,
                    section_id: *sid,
                    emb_state: *est,
                    is_public_at_build: u8::from(eff_pub),
                    flags: 0,
                },
                src_seg: u16::MAX,
                old_doc_id: li as u32,
            });
        }

        if surviving.is_empty() {
            return Ok(None);
        }

        // Global length-ordered sort: (doc_len asc, chunk_id asc) for tight Block-Max WAND pruning!
        surviving.sort_unstable_by(|a, b| {
            a.cm.doc_len
                .cmp(&b.cm.doc_len)
                .then_with(|| a.cm.chunk_id.cmp(&b.cm.chunk_id))
        });

        let doc_count = surviving.len() as u32;
        let mut old_to_new: Vec<Vec<u32>> = sources
            .iter()
            .enumerate()
            .map(|(si, s)| {
                if seg_live_slots[si].is_empty() {
                    Vec::new()
                } else {
                    vec![u32::MAX; s.header.doc_count as usize]
                }
            })
            .collect();
        let mut l0_new_doc_id = vec![u32::MAX; l0_docs.len()];
        let mut new_doc_lens: Vec<u16> = Vec::with_capacity(surviving.len());

        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut out = io::BufWriter::with_capacity(256 * 1024, File::create(path)?);
        out.write_all(&[0_u8; HEADER_BYTES])?;
        let mut cur_off = HEADER_BYTES as u64;
        let mut last_synced_off: u64 = 0;
        const PACED_SYNC_STEP_BYTES: u64 = 32 * 1024 * 1024;
        let maybe_pace_sync = |out_w: &mut io::BufWriter<File>, off: u64, last: &mut u64| -> io::Result<()> {
            if io_rate_limit_bps > 0 && off.saturating_sub(*last) >= PACED_SYNC_STEP_BYTES {
                out_w.flush()?;
                gbrain_wal::fs::sync_file_strict(out_w.get_ref())?;
                *last = off;
            }
            Ok(())
        };

        let chunk_meta_off = cur_off;
        let mut public_doc_count: u32 = 0;
        let mut total_doc_len: u64 = 0;
        let mut public_total_doc_len: u64 = 0;
        let mut present_slots = RoaringBitmap::new();
        let mut public_slots = RoaringBitmap::new();
        let mut new_doc_is_pub: Vec<u64> = vec![0_u64; surviving.len().div_ceil(64)];

        for (new_id, sm) in surviving.iter().enumerate() {
            let nid = new_id as u32;
            if sm.src_seg == u16::MAX {
                l0_new_doc_id[sm.old_doc_id as usize] = nid;
            } else {
                old_to_new[sm.src_seg as usize][sm.old_doc_id as usize] = nid;
            }
            new_doc_lens.push(sm.cm.doc_len.min(u32::from(u16::MAX)) as u16);
            present_slots.insert(sm.cm.dense_slot);
            total_doc_len += u64::from(sm.cm.doc_len);
            if sm.cm.is_public_at_build != 0 {
                public_slots.insert(sm.cm.dense_slot);
                new_doc_is_pub[new_id >> 6] |= 1_u64 << (new_id & 63);
                public_doc_count += 1;
                public_total_doc_len += u64::from(sm.cm.doc_len);
            }
            let enc = sm.cm.encode();
            out.write_all(&enc)?;
            if (new_id & 4095) == 4095 && !limiter.consume((4096 * CHUNK_META_BYTES) as u64, cancel) {
                drop(out);
                let _ = std::fs::remove_file(path);
                return Ok(None);
            }
        }
        let chunk_meta_len = (surviving.len() as u64) * (CHUNK_META_BYTES as u64);
        cur_off += chunk_meta_len;
        // Free Pass-1 metadata immediately before Pass 2!
        drop(surviving);

        // --- PASS 2: Streaming Term-by-Term Inverted Postings Merge (bounded RAM!) ---
        #[derive(Clone, Copy)]
        struct SegDictRef {
            th: u64,
            src_seg: u16,
            postings_off: u64,
            postings_len: u32,
        }
        let mut all_term_refs: Vec<SegDictRef> = Vec::new();
        let mut dict_read_buf = vec![0_u8; 4096 * DICT_ENTRY_BYTES_V4];
        for (si, seg) in sources.iter().enumerate() {
            if seg_live_slots[si].is_empty() || seg.header.dict_cap == 0 {
                continue;
            }
            let stride = seg.header.dict_entry_stride();
            let total_slots = seg.header.dict_cap as usize;
            let mut done = 0_usize;
            while done < total_slots {
                let batch = (total_slots - done).min(4096);
                let byte_len = batch * stride;
                seg.file.read_exact_at(
                    &mut dict_read_buf[..byte_len],
                    seg.header.dict_off + (done as u64) * (stride as u64),
                )?;
                if !limiter.consume(byte_len as u64, cancel) {
                    drop(out);
                    let _ = std::fs::remove_file(path);
                    return Ok(None);
                }
                for j in 0..batch {
                    let o = j * stride;
                    let th = u64::from_le_bytes(dict_read_buf[o..o + 8].try_into().unwrap());
                    if th == 0 {
                        continue;
                    }
                    let postings_off =
                        u64::from_le_bytes(dict_read_buf[o + 8..o + 16].try_into().unwrap());
                    let postings_len =
                        u32::from_le_bytes(dict_read_buf[o + 16..o + 20].try_into().unwrap());
                    all_term_refs.push(SegDictRef {
                        th,
                        src_seg: si as u16,
                        postings_off,
                        postings_len,
                    });
                }
                done += batch;
            }
        }
        drop(dict_read_buf);
        all_term_refs.sort_unstable_by(|a, b| a.th.cmp(&b.th).then_with(|| a.src_seg.cmp(&b.src_seg)));

        let mut l0_inverted: HashMap<u64, Vec<(u32, u16)>> = HashMap::new();
        for (li, (_, _, _, _, _, _, toks)) in l0_docs.iter().enumerate() {
            let nid = l0_new_doc_id[li];
            if nid == u32::MAX {
                continue;
            }
            for &(th, tf) in toks {
                l0_inverted.entry(th).or_default().push((nid, tf));
            }
        }
        drop(l0_new_doc_id);

        let mut dict_records: Vec<(u64, u64, u32, u32, u32)> = Vec::with_capacity(
            (all_term_refs.len() / sources.len().max(1)).saturating_add(l0_inverted.len()) + 64,
        );
        let mut raw_blob = Vec::with_capacity(64 * 1024);
        let mut merged_postings: Vec<(u32, u16, u16)> = Vec::with_capacity(4096);
        let mut posting_blob = Vec::with_capacity(4096);
        let mut block_hdrs = Vec::with_capacity(64);
        let mut block_data = Vec::with_capacity(4096);

        let mut idx = 0_usize;
        let mut terms_done = 0_usize;
        while idx < all_term_refs.len() {
            let th = all_term_refs[idx].th;
            let mut end = idx + 1;
            while end < all_term_refs.len() && all_term_refs[end].th == th {
                end += 1;
            }
            merged_postings.clear();
            for tr in &all_term_refs[idx..end] {
                let si = tr.src_seg as usize;
                let map = &old_to_new[si];
                raw_blob.resize(tr.postings_len as usize, 0);
                sources[si]
                    .file
                    .read_exact_at(&mut raw_blob, tr.postings_off)?;
                if !limiter.consume(u64::from(tr.postings_len), cancel) {
                    drop(out);
                    let _ = std::fs::remove_file(path);
                    return Ok(None);
                }
                let (blocks, data_start) = parse_wand_blocks(&raw_blob);
                for blk in &blocks {
                    let bslice = &raw_blob[data_start + blk.data_off as usize
                        ..data_start + blk.data_off as usize + blk.data_len as usize];
                    let mut pos = 0;
                    let mut old_doc = 0_u32;
                    for _ in 0..blk.count {
                        old_doc += decode_varint(bslice, &mut pos);
                        let tf = decode_varint(bslice, &mut pos);
                        let nid = map[old_doc as usize];
                        if nid != u32::MAX {
                            merged_postings.push((
                                nid,
                                tf.min(u32::from(u16::MAX)) as u16,
                                new_doc_lens[nid as usize],
                            ));
                        }
                    }
                }
            }
            if let Some(l0_list) = l0_inverted.remove(&th) {
                for (nid, tf) in l0_list {
                    merged_postings.push((nid, tf, new_doc_lens[nid as usize]));
                }
            }
            if !merged_postings.is_empty() {
                merged_postings.sort_unstable_by_key(|&(d, _, _)| d);
                let df = merged_postings.len() as u32;
                let mut pub_df = 0_u32;
                for &(nid, _, _) in &merged_postings {
                    if ((new_doc_is_pub[(nid as usize) >> 6] >> (nid & 63)) & 1) != 0 {
                        pub_df += 1;
                    }
                }
                encode_posting_blob(
                    &merged_postings,
                    &mut posting_blob,
                    &mut block_hdrs,
                    &mut block_data,
                );
                let p_off = cur_off;
                let p_len = posting_blob.len() as u32;
                out.write_all(&posting_blob)?;
                cur_off += u64::from(p_len);
                maybe_pace_sync(&mut out, cur_off, &mut last_synced_off)?;
                dict_records.push((th, p_off, p_len, df, pub_df));
                if !limiter.consume(u64::from(p_len), cancel) {
                    drop(out);
                    let _ = std::fs::remove_file(path);
                    return Ok(None);
                }
            }
            idx = end;
            terms_done += 1;
            if (terms_done & 255) == 0 && cancel.load(Ordering::Relaxed) {
                drop(out);
                let _ = std::fs::remove_file(path);
                return Ok(None);
            }
        }

        // Flush any brand-new terms present ONLY in extra_l0
        for (th, l0_list) in l0_inverted {
            merged_postings.clear();
            for (nid, tf) in l0_list {
                merged_postings.push((nid, tf, new_doc_lens[nid as usize]));
            }
            if !merged_postings.is_empty() {
                merged_postings.sort_unstable_by_key(|&(d, _, _)| d);
                let df = merged_postings.len() as u32;
                let mut pub_df = 0_u32;
                for &(nid, _, _) in &merged_postings {
                    if ((new_doc_is_pub[(nid as usize) >> 6] >> (nid & 63)) & 1) != 0 {
                        pub_df += 1;
                    }
                }
                encode_posting_blob(
                    &merged_postings,
                    &mut posting_blob,
                    &mut block_hdrs,
                    &mut block_data,
                );
                let p_off = cur_off;
                let p_len = posting_blob.len() as u32;
                out.write_all(&posting_blob)?;
                cur_off += u64::from(p_len);
                dict_records.push((th, p_off, p_len, df, pub_df));
            }
        }

        // Free Pass-2 remapping tables BEFORE writing dict & Pass 3!
        drop(all_term_refs);
        drop(old_to_new);
        drop(new_doc_lens);
        drop(new_doc_is_pub);
        drop(merged_postings);
        drop(posting_blob);
        drop(block_hdrs);
        drop(block_data);

        let dict_cap = ((dict_records.len() as u64).max(16) * 2).next_power_of_two();
        let mut dict_buf = vec![0_u8; (dict_cap as usize) * DICT_ENTRY_BYTES_V4];
        let dict_mask = (dict_cap - 1) as usize;
        for (th, p_off, p_len, df, pub_df) in dict_records {
            let mut di = (th as usize) & dict_mask;
            loop {
                let o = di * DICT_ENTRY_BYTES_V4;
                let ex = u64::from_le_bytes(dict_buf[o..o + 8].try_into().unwrap());
                if ex == 0 {
                    dict_buf[o..o + 8].copy_from_slice(&th.to_le_bytes());
                    dict_buf[o + 8..o + 16].copy_from_slice(&p_off.to_le_bytes());
                    dict_buf[o + 16..o + 20].copy_from_slice(&p_len.to_le_bytes());
                    dict_buf[o + 20..o + 24].copy_from_slice(&df.to_le_bytes());
                    dict_buf[o + 24..o + 28].copy_from_slice(&pub_df.to_le_bytes());
                    break;
                }
                di = (di + 1) & dict_mask;
            }
        }
        let dict_off = cur_off;
        for chunk in dict_buf.chunks(256 * 1024) {
            out.write_all(chunk)?;
            if !limiter.consume(chunk.len() as u64, cancel) {
                drop(out);
                let _ = std::fs::remove_file(path);
                return Ok(None);
            }
        }
        cur_off += dict_buf.len() as u64;
        drop(dict_buf);

        // --- PASS 3: Zero-Buffer Streaming K-Way Merge of Forward-Page Records by dense_slot ---
        let mut l0_fwd_map: HashMap<u32, Vec<usize>> = HashMap::new();
        for (li, (_, ds, _, _, _, _, _)) in l0_docs.iter().enumerate() {
            l0_fwd_map.entry(*ds).or_default().push(li);
        }
        let mut l0_fwd_sorted: Vec<u32> = l0_fwd_map.keys().copied().collect();
        l0_fwd_sorted.sort_unstable();
        let mut l0_fwd_pos = 0_usize;

        let mut streams: Vec<FwdIndexStream<'_>> = sources
            .iter()
            .enumerate()
            .map(|(si, seg)| FwdIndexStream::new(seg, &seg_live_slots[si]))
            .collect();

        // Min-heap of (dense_slot, src_id, roff, rlen); src_id == u16::MAX => extra_l0
        let mut heap: BinaryHeap<Reverse<(u32, u16, u32, u32)>> =
            BinaryHeap::with_capacity(sources.len() + 1);
        for (si, st) in streams.iter_mut().enumerate() {
            match st.next_live(&mut limiter, cancel) {
                Ok(Some((slot, roff, rlen))) => {
                    heap.push(Reverse((slot, si as u16, roff, rlen)));
                }
                Ok(None) => {}
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {
                    drop(out);
                    let _ = std::fs::remove_file(path);
                    return Ok(None);
                }
                Err(e) => return Err(e),
            }
        }
        if !l0_fwd_sorted.is_empty() {
            heap.push(Reverse((l0_fwd_sorted[0], u16::MAX, 0, 0)));
        }

        let fwd_data_off = cur_off;
        let mut fwd_data_written: u64 = 0;
        let mut fwd_index_buf: Vec<u8> = Vec::with_capacity((present_slots.len() as usize) * 12);
        let mut l0_rec_buf: Vec<u8> = Vec::with_capacity(4096);

        while let Some(Reverse((slot, src_id, roff, rlen))) = heap.pop() {
            let new_rec_off = u32::try_from(fwd_data_written)
                .map_err(|_| io::Error::other("merged fwd_data exceeded 4 GiB offset limit"))?;
            let new_rec_len: u32 = if src_id == u16::MAX {
                l0_rec_buf.clear();
                let idxs = &l0_fwd_map[&slot];
                let n_chunks_u16 = u16::try_from(idxs.len()).map_err(|_| {
                    io::Error::new(
                        io::ErrorKind::InvalidInput,
                        format!(
                            "slot {slot} chunk count {} exceeds u16::MAX ({})",
                            idxs.len(),
                            u16::MAX
                        ),
                    )
                })?;
                l0_rec_buf.extend_from_slice(&n_chunks_u16.to_le_bytes());
                for &li in idxs {
                    let (cid, ds, sid, est, is_pub, dl, toks) = &l0_docs[li];
                    let n_terms_u16 = u16::try_from(toks.len()).map_err(|_| {
                        io::Error::new(
                            io::ErrorKind::InvalidInput,
                            format!(
                                "chunk {cid} (slot {ds}) unique term count {} exceeds u16::MAX ({})",
                                toks.len(),
                                u16::MAX
                            ),
                        )
                    })?;
                    l0_rec_buf.extend_from_slice(&cid.to_le_bytes());
                    l0_rec_buf.extend_from_slice(&ds.to_le_bytes());
                    l0_rec_buf.extend_from_slice(&dl.to_le_bytes());
                    l0_rec_buf.extend_from_slice(&sid.to_le_bytes());
                    l0_rec_buf.push(*est);
                    let eff_pub = public_pages_override.map_or(*is_pub, |pub_bm| pub_bm.contains(*ds));
                    l0_rec_buf.push(u8::from(eff_pub));
                    l0_rec_buf.extend_from_slice(&n_terms_u16.to_le_bytes());
                    for &(th, tf) in toks {
                        l0_rec_buf.extend_from_slice(&th.to_le_bytes());
                        l0_rec_buf.extend_from_slice(&tf.to_le_bytes());
                    }
                }
                out.write_all(&l0_rec_buf)?;
                l0_fwd_pos += 1;
                if l0_fwd_pos < l0_fwd_sorted.len() {
                    heap.push(Reverse((l0_fwd_sorted[l0_fwd_pos], u16::MAX, 0, 0)));
                }
                l0_rec_buf.len() as u32
            } else {
                let si = src_id as usize;
                raw_blob.resize(rlen as usize, 0);
                sources[si]
                    .file
                    .read_exact_at(&mut raw_blob, sources[si].header.fwd_data_off + u64::from(roff))?;
                if let Some(pub_bm) = public_pages_override {
                    patch_fwd_record_public_flag(&mut raw_blob, pub_bm.contains(slot));
                }
                out.write_all(&raw_blob)?;
                match streams[si].next_live(&mut limiter, cancel) {
                    Ok(Some((nslot, nroff, nrlen))) => {
                        heap.push(Reverse((nslot, src_id, nroff, nrlen)));
                    }
                    Ok(None) => {}
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => {
                        drop(out);
                        let _ = std::fs::remove_file(path);
                        return Ok(None);
                    }
                    Err(e) => return Err(e),
                }
                rlen
            };

            fwd_data_written += u64::from(new_rec_len);
            maybe_pace_sync(&mut out, cur_off + fwd_data_written, &mut last_synced_off)?;
            fwd_index_buf.extend_from_slice(&slot.to_le_bytes());
            fwd_index_buf.extend_from_slice(&new_rec_off.to_le_bytes());
            fwd_index_buf.extend_from_slice(&new_rec_len.to_le_bytes());

            if !limiter.consume(u64::from(new_rec_len) * 2, cancel) {
                drop(out);
                let _ = std::fs::remove_file(path);
                return Ok(None);
            }
        }
        cur_off += fwd_data_written;

        let fwd_index_off = cur_off;
        let fwd_index_count = (fwd_index_buf.len() / 12) as u32;
        for chunk in fwd_index_buf.chunks(256 * 1024) {
            out.write_all(chunk)?;
            if !limiter.consume(chunk.len() as u64, cancel) {
                drop(out);
                let _ = std::fs::remove_file(path);
                return Ok(None);
            }
        }
        cur_off += fwd_index_buf.len() as u64;
        drop(fwd_index_buf);

        // Trailing present_slots + public_slots Roaring bitmaps
        let slots_bm_off = cur_off;
        let mut bm_bytes = Vec::with_capacity(present_slots.serialized_size());
        present_slots.serialize_into(&mut bm_bytes)?;
        let slots_bm_len = bm_bytes.len() as u32;
        out.write_all(&bm_bytes)?;
        cur_off += u64::from(slots_bm_len);

        let pub_slots_bm_off = cur_off;
        let mut pub_bm_bytes = Vec::with_capacity(public_slots.serialized_size());
        public_slots.serialize_into(&mut pub_bm_bytes)?;
        let pub_slots_bm_len = pub_bm_bytes.len() as u32;
        out.write_all(&pub_bm_bytes)?;
        out.flush()?;
        let file = out.into_inner()?;

        let hdr = SegmentHeader {
            format_v4: true,
            seg_gen,
            min_lsn,
            max_lsn,
            doc_count,
            public_doc_count,
            total_doc_len,
            public_total_doc_len,
            dict_off,
            dict_cap,
            chunk_meta_off,
            chunk_meta_len,
            fwd_index_off,
            fwd_index_count,
            fwd_data_off,
            slots_bm_off,
            slots_bm_len,
            pub_slots_bm_off,
            pub_slots_bm_len,
        };
        file.write_all_at(&hdr.encode(), 0)?;
        Ok(Some(hdr))
    }

    /// Opens an existing `GBBM2503` segment lazily (zero full-dict or chunk-meta load!).
    pub fn open(path: impl AsRef<Path>) -> io::Result<Arc<Self>> {
        let path = path.as_ref().to_path_buf();
        let file = File::open(&path)?;
        let file_len = file.metadata()?.len();
        if file_len < HEADER_BYTES as u64 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "truncated GBBM2503"));
        }
        let mut hbuf = [0_u8; HEADER_BYTES];
        file.read_exact_at(&mut hbuf, 0)?;
        let header = SegmentHeader::decode(&hbuf, file_len)?;
        let slots_end = header
            .slots_bm_off
            .checked_add(u64::from(header.slots_bm_len))
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "slots_bm offset overflow"))?;
        if slots_end > file_len || header.slots_bm_len as usize > 128 * 1024 * 1024 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "corrupt GBBM2503 slots_bm bounds exceed file length",
            ));
        }
        let dict_bytes = header
            .dict_cap
            .checked_mul(header.dict_entry_stride() as u64)
            .and_then(|n| header.dict_off.checked_add(n))
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "dict offset overflow"))?;
        if dict_bytes > file_len {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "corrupt GBBM2503/GBBM2504 dict bounds exceed file length",
            ));
        }

        let mut bm_buf = vec![0_u8; header.slots_bm_len as usize];
        if !bm_buf.is_empty() {
            file.read_exact_at(&mut bm_buf, header.slots_bm_off)?;
        }
        let present_slots = if bm_buf.is_empty() {
            RoaringBitmap::new()
        } else {
            RoaringBitmap::deserialize_from(io::Cursor::new(&bm_buf))?
        };
        let public_slots = if header.format_v4 {
            let pub_end = header
                .pub_slots_bm_off
                .checked_add(u64::from(header.pub_slots_bm_len))
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, "pub_slots_bm offset overflow")
                })?;
            if pub_end > file_len || header.pub_slots_bm_len as usize > 128 * 1024 * 1024 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "corrupt GBBM2504 pub_slots_bm bounds exceed file length",
                ));
            }
            let mut pub_buf = vec![0_u8; header.pub_slots_bm_len as usize];
            if !pub_buf.is_empty() {
                file.read_exact_at(&mut pub_buf, header.pub_slots_bm_off)?;
            }
            let bm = if pub_buf.is_empty() {
                RoaringBitmap::new()
            } else {
                RoaringBitmap::deserialize_from(io::Cursor::new(&pub_buf))?
            };
            Some(bm)
        } else {
            None
        };

        Ok(Arc::new(Self {
            path,
            header,
            file,
            file_len,
            page_cache: ShardedPageCache::new(),
            dict_cache: RwLock::new(HashMap::new()),
            posting_cache: RwLock::new((0, HashMap::new())),
            present_slots,
            public_slots,
            slot_stats: RwLock::new(HashMap::new()),
        }))
    }

    /// Probes the on-disk open-addressed term hash table via `FileExt::read_at` (zero full dict load!).
    pub fn lookup_term(&self, th: u64) -> io::Result<Option<DictEntry>> {
        if self.header.dict_cap == 0 {
            return Ok(None);
        }
        if let Some(&cached) = self.dict_cache.read().unwrap().get(&th) {
            return Ok(cached);
        }
        let stride = self.header.dict_entry_stride();
        let mask = self.header.dict_cap - 1;
        let mut idx = th & mask;
        let mut buf = [0_u8; DICT_ENTRY_BYTES_V4];
        let mut found = None;
        for _ in 0..self.header.dict_cap {
            let off = self.header.dict_off + idx * (stride as u64);
            self.file.read_exact_at(&mut buf[..stride], off)?;
            let k = u64::from_le_bytes(buf[0..8].try_into().unwrap());
            if k == 0 {
                break;
            }
            if k == th {
                let public_df = if self.header.format_v4 {
                    Some(u32::from_le_bytes(buf[24..28].try_into().unwrap()))
                } else {
                    None
                };
                found = Some(DictEntry {
                    postings_off: u64::from_le_bytes(buf[8..16].try_into().unwrap()),
                    postings_len: u32::from_le_bytes(buf[16..20].try_into().unwrap()),
                    df: u32::from_le_bytes(buf[20..24].try_into().unwrap()),
                    public_df,
                });
                break;
            }
            idx = (idx + 1) & mask;
        }
        let mut w = self.dict_cache.write().unwrap();
        if w.len() >= MAX_DICT_CACHE_ENTRIES {
            let mut keep = true;
            w.retain(|_, _| {
                keep = !keep;
                keep
            });
        }
        w.insert(th, found);
        Ok(found)
    }

    /// Returns hot term hashes currently in `dict_cache` so Tier-2 compaction can pre-warm the
    /// merged segment BEFORE atomic manifest swap (zero thundering-herd cache-miss stampede!).
    pub fn cached_hot_terms(&self, limit: usize) -> Vec<u64> {
        let g = self.dict_cache.read().unwrap();
        g.iter()
            .filter_map(|(&th, opt)| opt.map(|_| th))
            .take(limit)
            .collect()
    }

    /// Reads and caches the parsed posting list (block headers + raw varint blob) in ONE `FileExt::read_at`,
    /// backed by a bounded 48 MiB lazy warm cache with partial eviction (0 B at cold open).
    pub fn read_postings_parsed(&self, entry: DictEntry) -> io::Result<Arc<ParsedPostingBlob>> {
        if let Some(arc) = self.posting_cache.read().unwrap().1.get(&entry.postings_off) {
            return Ok(Arc::clone(arc));
        }
        let postings_end = entry
            .postings_off
            .checked_add(u64::from(entry.postings_len))
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "postings offset overflow"))?;
        if postings_end > self.file_len || entry.postings_len as usize > 256 * 1024 * 1024 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "corrupt GBBM2503 posting slice exceeds file length",
            ));
        }
        let mut buf = vec![0_u8; entry.postings_len as usize];
        self.file.read_exact_at(&mut buf, entry.postings_off)?;
        if buf.len() < 4 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "truncated posting blob header",
            ));
        }
        let declared_blocks = u32::from_le_bytes(buf[0..4].try_into().unwrap()) as usize;
        let max_blocks = (buf.len() - 4) / 20;
        if declared_blocks > max_blocks {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "posting blob declares {} blocks exceeding buffer capacity ({})",
                    declared_blocks, max_blocks
                ),
            ));
        }
        let (blocks, data_start) = parse_wand_blocks(&buf);
        let seg_avgdl = if self.header.doc_count > 0 {
            (self.header.total_doc_len as f64) / f64::from(self.header.doc_count)
        } else {
            1.0
        };
        let norm_block_ubs: Vec<f64> = blocks
            .iter()
            .map(|blk| {
                let tf = f64::from(blk.max_tf);
                let dl = f64::from(blk.min_dl.max(1));
                (tf * (BM25_K1 + 1.0))
                    / (tf + BM25_K1 * (1.0 - BM25_B + BM25_B * (dl / seg_avgdl.max(1e-9))))
                    + BM25_PLUS_DELTA
            })
            .collect();
        let mut norm_suffix_ubs = vec![0.0_f64; norm_block_ubs.len()];
        let mut run_max = 0.0_f64;
        for bi in (0..norm_block_ubs.len()).rev() {
            if norm_block_ubs[bi] > run_max {
                run_max = norm_block_ubs[bi];
            }
            norm_suffix_ubs[bi] = run_max;
        }
        let mem_bytes = buf.len() + blocks.len() * (std::mem::size_of::<WandBlockMeta>() + 16);
        let arc = Arc::new(ParsedPostingBlob {
            blob: buf,
            blocks,
            data_start,
            seg_avgdl,
            norm_block_ubs,
            norm_suffix_ubs,
        });
        if mem_bytes <= MAX_POSTING_CACHE_BYTES / 2 {
            let mut w = self.posting_cache.write().unwrap();
            if w.0 + mem_bytes > MAX_POSTING_CACHE_BYTES {
                let mut keep = true;
                w.1.retain(|_, _| {
                    keep = !keep;
                    keep
                });
                w.0 = w
                    .1
                    .values()
                    .map(|p| p.blob.len() + p.blocks.len() * std::mem::size_of::<WandBlockMeta>())
                    .sum();
            }
            w.0 += mem_bytes;
            w.1.insert(entry.postings_off, Arc::clone(&arc));
        }
        Ok(arc)
    }

    #[inline]
    pub fn read_page_raw(&self, page_idx: u64) -> io::Result<Arc<Vec<u8>>> {
        self.page_cache.read_page(&self.file, self.file_len, page_idx)
    }

    fn read_bytes_cached(&self, abs_off: u64, dst: &mut [u8]) -> io::Result<()> {
        let mut rem = dst.len();
        let mut dst_pos = 0_usize;
        let mut cur_off = abs_off;
        while rem > 0 {
            let page_idx = cur_off / PAGE_SIZE as u64;
            let in_page = (cur_off % PAGE_SIZE as u64) as usize;
            let page = self.page_cache.read_page(&self.file, self.file_len, page_idx)?;
            if in_page >= page.len() {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "cached page read beyond segment EOF",
                ));
            }
            let take = rem.min(page.len() - in_page);
            dst[dst_pos..dst_pos + take].copy_from_slice(&page[in_page..in_page + take]);
            cur_off += take as u64;
            dst_pos += take;
            rem -= take;
        }
        Ok(())
    }

    /// Reads 24-byte `ChunkMetaDisk` via the 64-shard bounded 4 KiB page cache!
    pub fn read_chunk_meta(&self, doc_id: u32) -> io::Result<ChunkMetaDisk> {
        let abs_off = self
            .header
            .chunk_meta_off
            .checked_add(u64::from(doc_id) * CHUNK_META_BYTES as u64)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "chunk_meta offset overflow"))?;
        let end_off = abs_off
            .checked_add(CHUNK_META_BYTES as u64)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "chunk_meta end overflow"))?;
        if end_off > self.file_len {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "chunk_meta offset out of bounds",
            ));
        }
        let page_idx = abs_off / PAGE_SIZE as u64;
        let in_page = (abs_off % PAGE_SIZE as u64) as usize;
        let page = self.page_cache.read_page(&self.file, self.file_len, page_idx)?;
        if in_page > page.len() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "truncated chunk_meta page",
            ));
        }
        if in_page + CHUNK_META_BYTES <= page.len() {
            let arr: [u8; CHUNK_META_BYTES] = page[in_page..in_page + CHUNK_META_BYTES]
                .try_into()
                .unwrap();
            return Ok(ChunkMetaDisk::decode(&arr));
        }
        let mut raw = [0_u8; CHUNK_META_BYTES];
        let first = page.len() - in_page;
        raw[..first].copy_from_slice(&page[in_page..in_page + first]);
        let next_page = self
            .page_cache
            .read_page(&self.file, self.file_len, page_idx + 1)?;
        let need = CHUNK_META_BYTES - first;
        if next_page.len() < need {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "truncated next chunk_meta page",
            ));
        }
        raw[first..].copy_from_slice(&next_page[..need]);
        Ok(ChunkMetaDisk::decode(&raw))
    }

    /// Reads a single page's forward chunk records via binary search on `fwd_index` (`FileExt::read_at`)
    /// — powers sub-millisecond Forward-Page Rare Pushdown (`<= 512` pages)!
    pub fn read_forward_slot(&self, target_slot: u32) -> io::Result<Vec<ForwardChunkRec>> {
        if !self.present_slots.contains(target_slot) || self.header.fwd_index_count == 0 {
            return Ok(Vec::new());
        }
        let mut lo = 0_u32;
        let mut hi = self.header.fwd_index_count;
        let mut idx_buf = [0_u8; 12];
        let mut found: Option<(u32, u32)> = None;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            self.read_bytes_cached(self.header.fwd_index_off + u64::from(mid) * 12, &mut idx_buf)?;
            let slot = u32::from_le_bytes(idx_buf[0..4].try_into().unwrap());
            if slot == target_slot {
                let roff = u32::from_le_bytes(idx_buf[4..8].try_into().unwrap());
                let rlen = u32::from_le_bytes(idx_buf[8..12].try_into().unwrap());
                found = Some((roff, rlen));
                break;
            } else if slot < target_slot {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let Some((roff, rlen)) = found else {
            return Ok(Vec::new());
        };
        let fwd_start = self
            .header
            .fwd_data_off
            .checked_add(u64::from(roff))
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "fwd_data offset overflow"))?;
        let fwd_end = fwd_start
            .checked_add(u64::from(rlen))
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "fwd_data end overflow"))?;
        if fwd_end > self.file_len || rlen as usize > 64 * 1024 * 1024 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "corrupt forward record bounds exceed file length",
            ));
        }
        let mut raw = vec![0_u8; rlen as usize];
        self.file.read_exact_at(&mut raw, fwd_start)?;
        if raw.len() < 2 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "truncated forward record header",
            ));
        }
        let mut pos = 0;
        let n_chunks = u16::from_le_bytes([raw[pos], raw[pos + 1]]) as usize;
        pos += 2;
        if n_chunks > (raw.len() - pos) / 22 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "corrupt forward record chunk count exceeds buffer",
            ));
        }
        let mut out = Vec::with_capacity(n_chunks);
        for _ in 0..n_chunks {
            if pos + 22 > raw.len() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "truncated forward chunk header",
                ));
            }
            let chunk_id = u64::from_le_bytes(raw[pos..pos + 8].try_into().unwrap());
            pos += 8;
            let dense_slot = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap());
            pos += 4;
            let doc_len = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap());
            pos += 4;
            let section_id = u16::from_le_bytes([raw[pos], raw[pos + 1]]);
            pos += 2;
            let emb_state = raw[pos];
            pos += 1;
            let is_public_at_build = raw[pos] != 0;
            pos += 1;
            let n_terms = u16::from_le_bytes([raw[pos], raw[pos + 1]]) as usize;
            pos += 2;
            let term_bytes = n_terms
                .checked_mul(10)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "forward term count overflow"))?;
            if pos + term_bytes > raw.len() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "truncated forward chunk terms",
                ));
            }
            let mut terms = Vec::with_capacity(n_terms);
            for _ in 0..n_terms {
                let th = u64::from_le_bytes(raw[pos..pos + 8].try_into().unwrap());
                pos += 8;
                let tf = u16::from_le_bytes([raw[pos], raw[pos + 1]]);
                pos += 2;
                terms.push((th, tf));
            }
            out.push(ForwardChunkRec {
                chunk_id,
                dense_slot,
                doc_len,
                section_id,
                emb_state,
                is_public_at_build,
                terms,
            });
        }
        Ok(out)
    }

    /// Computes exact `(chunks, public_chunks, dl, public_dl)` for one slot in this segment (cached).
    pub fn slot_doc_stats(&self, slot: u32) -> io::Result<(u32, u32, u64, u64)> {
        if let Some(&st) = self.slot_stats.read().unwrap().get(&slot) {
            return Ok(st);
        }
        let recs = self.read_forward_slot(slot)?;
        let mut cnt = 0_u32;
        let mut pcnt = 0_u32;
        let mut dl = 0_u64;
        let mut pdl = 0_u64;
        for r in recs {
            cnt += 1;
            dl += u64::from(r.doc_len);
            if r.is_public_at_build {
                pcnt += 1;
                pdl += u64::from(r.doc_len);
            }
        }
        let res = (cnt, pcnt, dl, pdl);
        let mut w = self.slot_stats.write().unwrap();
        if w.len() > 32_768 {
            w.clear();
        }
        w.insert(slot, res);
        Ok(res)
    }

    /// Computes exact `(chunks, public_chunks, dl, public_dl)` for a batch of slots.
    /// Uses cached forward-slot lookups for small sets (`<= 64` missing) and a single sequential
    /// 256 KiB-buffered `chunk_meta` scan for large sets (eliminating O(|flips| * log N) random syscalls!).
    #[allow(clippy::type_complexity)]
    pub fn compute_slot_stats_batch(
        &self,
        slots: &RoaringBitmap,
    ) -> io::Result<HashMap<u32, (u32, u32, u64, u64)>> {
        let mut out: HashMap<u32, (u32, u32, u64, u64)> = HashMap::with_capacity(slots.len() as usize);
        let mut missing = RoaringBitmap::new();
        {
            let r = self.slot_stats.read().unwrap();
            for s in slots.iter() {
                if let Some(&st) = r.get(&s) {
                    out.insert(s, st);
                } else {
                    missing.insert(s);
                }
            }
        }
        if missing.is_empty() {
            return Ok(out);
        }
        if missing.len() <= 64 {
            for s in missing.iter() {
                out.insert(s, self.slot_doc_stats(s)?);
            }
            return Ok(out);
        }

        let mut scanned: HashMap<u32, (u32, u32, u64, u64)> =
            HashMap::with_capacity(missing.len() as usize);
        const BATCH_DOCS: usize = 10_240; // ~240 KiB sequential read chunks
        let mut buf = vec![0_u8; BATCH_DOCS * CHUNK_META_BYTES];
        let total = self.header.doc_count as usize;
        let mut done = 0_usize;
        while done < total {
            let batch = (total - done).min(BATCH_DOCS);
            let byte_len = batch * CHUNK_META_BYTES;
            self.file.read_exact_at(
                &mut buf[..byte_len],
                self.header.chunk_meta_off + (done as u64) * (CHUNK_META_BYTES as u64),
            )?;
            for j in 0..batch {
                let o = j * CHUNK_META_BYTES;
                let dense_slot = u32::from_le_bytes(buf[o + 8..o + 12].try_into().unwrap());
                if !missing.contains(dense_slot) {
                    continue;
                }
                let doc_len = u32::from_le_bytes(buf[o + 12..o + 16].try_into().unwrap());
                let is_pub = buf[o + 19] != 0;
                let e = scanned.entry(dense_slot).or_insert((0, 0, 0, 0));
                e.0 += 1;
                e.2 += u64::from(doc_len);
                if is_pub {
                    e.1 += 1;
                    e.3 += u64::from(doc_len);
                }
            }
            done += batch;
        }
        for s in missing.iter() {
            let st = scanned.get(&s).copied().unwrap_or((0, 0, 0, 0));
            out.insert(s, st);
        }
        if missing.len() <= 4096 {
            let mut w = self.slot_stats.write().unwrap();
            if w.len() + missing.len() as usize > 32_768 {
                w.clear();
            }
            for s in missing.iter() {
                w.insert(s, out[&s]);
            }
        }
        Ok(out)
    }

    /// Exports all surviving (non-dead) chunks from this segment for small Tier-1 merges.
    pub fn export_surviving_chunks<F>(&self, mut is_slot_dead: F) -> io::Result<Vec<Bm25ChunkInput>>
    where
        F: FnMut(u32) -> bool,
    {
        let mut out = Vec::new();
        for slot in self.present_slots.iter() {
            if is_slot_dead(slot) {
                continue;
            }
            for rec in self.read_forward_slot(slot)? {
                out.push(Bm25ChunkInput {
                    chunk_id: rec.chunk_id,
                    dense_slot: rec.dense_slot,
                    section_id: rec.section_id,
                    emb_state: rec.emb_state,
                    is_public_at_build: rec.is_public_at_build,
                    text: String::new(),
                    pre_tokens: Some((rec.doc_len, rec.terms)),
                });
            }
        }
        Ok(out)
    }

    pub fn cache_stats(&self) -> (u64, u64) {
        (
            self.page_cache.hits.load(Ordering::Relaxed),
            self.page_cache.misses.load(Ordering::Relaxed),
        )
    }
}

fn patch_fwd_record_public_flag(raw: &mut [u8], is_pub: bool) {
    if raw.len() < 2 {
        return;
    }
    let n_chunks = u16::from_le_bytes([raw[0], raw[1]]) as usize;
    let mut pos = 2_usize;
    let pub_byte = u8::from(is_pub);
    for _ in 0..n_chunks {
        if pos + 22 > raw.len() {
            break;
        }
        raw[pos + 19] = pub_byte;
        let n_terms = u16::from_le_bytes([raw[pos + 20], raw[pos + 21]]) as usize;
        pos += 22 + n_terms * 10;
    }
}

pub fn parse_wand_blocks(blob: &[u8]) -> (Vec<WandBlockMeta>, usize) {
    if blob.len() < 4 {
        return (Vec::new(), 0);
    }
    let num_blocks = u32::from_le_bytes(blob[0..4].try_into().unwrap()) as usize;
    let max_blocks = (blob.len() - 4) / 20;
    if num_blocks > max_blocks {
        return (Vec::new(), 0);
    }
    let data_start = 4 + num_blocks * 20;
    let mut blocks = Vec::with_capacity(num_blocks);
    let mut pos = 4;
    for _ in 0..num_blocks {
        let max_doc_id = u32::from_le_bytes(blob[pos..pos + 4].try_into().unwrap());
        let min_dl = u16::from_le_bytes([blob[pos + 4], blob[pos + 5]]);
        let max_tf = u16::from_le_bytes([blob[pos + 6], blob[pos + 7]]);
        let count = u16::from_le_bytes([blob[pos + 8], blob[pos + 9]]);
        let max_dl = u16::from_le_bytes([blob[pos + 10], blob[pos + 11]]);
        let data_off = u32::from_le_bytes(blob[pos + 12..pos + 16].try_into().unwrap());
        let data_len = u32::from_le_bytes(blob[pos + 16..pos + 20].try_into().unwrap());
        let end = data_start
            .checked_add(data_off as usize)
            .and_then(|v| v.checked_add(data_len as usize));
        if end.is_none_or(|e| e > blob.len()) {
            return (Vec::new(), 0);
        }
        blocks.push(WandBlockMeta {
            max_doc_id,
            min_dl,
            max_tf,
            count,
            max_dl,
            data_off,
            data_len,
        });
        pos += 20;
    }
    (blocks, pos)
}
