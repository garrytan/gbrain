//! Pure-safe immutable Block-Max WAND BM25 segment (`GBBM2502`), lazy per-block CRC32C via
//! `FileExt::read_at`, atomic `CURRENT`, streaming k-way merge `SegmentBuilder`, and `verify_integrity`.

use std::cmp::{Ordering, Reverse};
use std::collections::{BTreeMap, BinaryHeap, HashMap};
use std::fmt::Write as _;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::os::unix::fs::{DirBuilderExt, FileExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use gbrain_next_storage::{atomic_write_0600, sync_dir};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::crc32c::crc32c;
use crate::error::IndexError;
use crate::tokenize::tokenize_text;

/// Magic bytes for `GBBM2502` immutable segment files.
pub const SEGMENT_MAGIC: &[u8; 8] = b"GBBM2502";
/// On-disk segment schema version.
pub const SEGMENT_VERSION: u32 = 2;
/// Number of postings per Block-Max WAND postings block.
pub const POSTINGS_BLOCK_DOCS: usize = 128;
/// Number of sorted terms per CRC32C-verified dictionary block.
pub const TERM_BLOCK_SIZE: usize = 64;
/// Number of fixed-size records per CRC32C-verified paged table block.
pub const DOC_PAGE_ENTRIES: usize = 2048;
/// Default in-memory run budget before spilling a sorted micro-run to disk (12 MiB).
pub const DEFAULT_RUN_BUDGET_BYTES: usize = 12 * 1024 * 1024;
/// Active segment pointer filename written atomically + `fsync(dir)`.
pub const CURRENT_MANIFEST_FILE: &str = "CURRENT";
const FOOTER_TAIL: usize = 12;
const DOC_REC_LEN: usize = 16;
const SLOT_REC_LEN: usize = 28;
const BLOCK_DIR_LEN: usize = 14;
const PUBLIC_BIT: u32 = 1 << 31;
const LEN_MASK: u32 = !PUBLIC_BIT;
/// Number of lock-striped shards in `Bm25Segment.page_cache`.
pub const PAGE_CACHE_SHARDS: usize = 64;
/// Cached pages retained per shard (`64 * 4 = 256` total slots).
pub const PAGE_CACHE_SLOTS_PER_SHARD: usize = 4;
/// Total cached pages across all shards (`>= 256`).
pub const PAGE_CACHE_TOTAL_SLOTS: usize = PAGE_CACHE_SHARDS * PAGE_CACHE_SLOTS_PER_SHARD;
const MAX_LZ4_DECODE_BYTES: usize = 64 * 1024 * 1024;
const MAX_CURRENT_BYTES: u64 = 64 * 1024;
const MAX_MERGE_FANIN: usize = 64;
const REG_DOCS: usize = 0;
static BUILD_SEQ: AtomicU64 = AtomicU64::new(1);
fn create_dir_0700(p: &Path) -> io::Result<()> {
    DirBuilder::new().recursive(true).mode(0o700).create(p)
}
pub(crate) fn open_readonly_nofollow(p: &Path) -> io::Result<File> {
    let mut oo = OpenOptions::new();
    oo.read(true);
    #[cfg(unix)]
    oo.custom_flags(
        (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK)
            .bits()
            .cast_signed(),
    );
    let f = oo.open(p)?;
    if !f.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a regular file",
        ));
    }
    Ok(f)
}
fn create_file_0600(p: &Path) -> io::Result<File> {
    OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(p)
}
pub(crate) fn sweep_orphan_files(dir: &Path, active: Option<&str>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let n = e.file_name();
        let Some(s) = n.to_str() else { continue };
        if s.starts_with(".bm25-build-") {
            let _ = fs::remove_dir_all(e.path());
        } else if s.starts_with("bm25-")
            && Path::new(s)
                .extension()
                .is_some_and(|x| x.eq_ignore_ascii_case("seg"))
            && active != Some(s)
        {
            let _ = fs::remove_file(e.path());
        }
    }
}
const REG_SLOTS: usize = 1;
const REG_POST: usize = 2;
const REG_DICT: usize = 3;
const REG_FENCE: usize = 4;
type Res<T> = Result<T, IndexError>;
type PageCacheShard = (usize, Vec<((usize, u64), Arc<[u8]>)>);

#[inline]
fn page_cache_shard(reg: usize, page_idx: usize) -> usize {
    let mut h = ((reg as u64) << 32) ^ (page_idx as u64);
    h ^= h >> 30;
    h = h.wrapping_mul(0xbf58_476d_1ce4_e5b9);
    h ^= h >> 27;
    (h as usize) & (PAGE_CACHE_SHARDS - 1)
}
type TermBlock = Vec<(String, TermMeta)>;
type RunHead = (Vec<u8>, u32, u32, u32);
struct HashWriter<W>(W, Sha256, u64);
impl<W: Write> Write for HashWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.0.write(buf)?;
        self.1.update(&buf[..n]);
        self.2 += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}
fn verify_crc<'a>(buf: &'a [u8], msg: &str) -> Res<&'a [u8]> {
    let n = buf.len();
    if n < 4 || u32_le(buf, n - 4) != crc32c(&buf[..n - 4]) {
        return Err(IndexError::rebuilding(msg));
    }
    Ok(&buf[..n - 4])
}
fn seal_lz4<T: Serialize>(val: &T) -> Res<Vec<u8>> {
    let raw = serde_json::to_vec(val).map_err(|e| IndexError::io(e.to_string()))?;
    let mut b = lz4_flex::compress_prepend_size(&raw);
    b.extend_from_slice(&crc32c(&b).to_le_bytes());
    Ok(b)
}
fn open_lz4<T: serde::de::DeserializeOwned>(buf: &[u8], msg: &str) -> Res<T> {
    let data = verify_crc(buf, msg)?;
    if data.len() < 4 || (u32_le(data, 0) as usize) > MAX_LZ4_DECODE_BYTES {
        return Err(IndexError::rebuilding(msg));
    }
    let raw = lz4_flex::decompress_size_prepended(data).map_err(|_| IndexError::rebuilding(msg))?;
    serde_json::from_slice(&raw).map_err(|_| IndexError::rebuilding(msg))
}
fn field_key(field: FieldKind, term: &str) -> String {
    let mut s = String::with_capacity(1 + term.len());
    s.push(if field == FieldKind::Body {
        '\0'
    } else {
        '\x01'
    });
    s.push_str(term);
    s
}

/// Atomic `CURRENT` manifest pointing to the active immutable `bm25.seg`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CurrentManifest {
    /// Segment schema version.
    pub version: u32,
    /// Relative segment filename.
    pub segment_file: String,
    /// Watermark epoch `E_c` baked into this segment.
    pub epoch: u64,
    /// Expected byte length of the segment file.
    pub file_len: u64,
    /// Lowercase hex SHA-256 over the full segment file.
    pub sha256: String,
}

/// Result returned by offline full-file `verify_integrity()`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SegmentIntegrityReport {
    /// Relative segment filename verified.
    pub segment_file: String,
    /// Segment epoch.
    pub epoch: u64,
    /// Total file bytes hashed.
    pub file_len: u64,
    /// Computed SHA-256 hex digest.
    pub sha256: String,
    /// Total CRC32C-checked blocks verified.
    pub blocks_verified: u64,
    /// Indexed body chunk count.
    pub num_docs: u32,
    /// Indexed title count.
    pub num_title_docs: u32,
}

/// Receipt returned by `SegmentBuilder::finish()`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SegmentBuildReceipt {
    /// Manifest written to `CURRENT`.
    pub manifest: CurrentManifest,
    /// Total body chunks indexed.
    pub num_docs: u32,
    /// Public-world body chunks indexed.
    pub num_public_docs: u32,
    /// Total title docs indexed.
    pub num_title_docs: u32,
    /// Spilled sorted micro-runs during streaming build.
    pub runs_spilled: u32,
    /// Total k-way merge passes executed.
    pub merge_passes: u32,
}

/// One indexed body chunk record stored in the paged doc table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DocRecord {
    /// Stable monotonic `ChunkId`.
    pub chunk_id: u64,
    /// Owning page `dense_slot`.
    pub dense_slot: u32,
    /// Token count (`doc_len`) of this chunk.
    pub doc_len: u32,
    /// True iff owning page policy is static public-world (`a11 F1`).
    pub is_public_world: bool,
}

/// Per-`dense_slot` summary for O(1) exact tombstone `N`/`avgdl` adjustment (Condition 2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SlotSummary {
    /// Owning page `dense_slot`.
    pub dense_slot: u32,
    /// Body chunk count in the base segment.
    pub chunk_count: u32,
    /// Sum of body `doc_len` in the base segment.
    pub total_doc_len: u64,
    /// Title token length in the base segment.
    pub title_doc_len: u32,
    /// First body `doc_id` owned by this slot (valid when `chunk_count > 0`).
    pub min_doc_id: u32,
    /// Last body `doc_id` owned by this slot (valid when `chunk_count > 0`).
    pub max_doc_id: u32,
    /// True iff indexed as static public-world.
    pub is_public_world: bool,
}

/// Decoded term dictionary metadata for one body or title term.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TermMeta {
    /// Total document frequency.
    pub df_total: u32,
    /// Static public-world document frequency (`a11 F1`).
    pub df_public: u32,
    /// Global maximum `tf` across postings.
    pub max_tf: u16,
    /// Global minimum `doc_len` (`>= 1`).
    pub min_dl: u32,
    /// Byte offset inside the postings region where the block directory starts.
    pub postings_rel_off: u64,
    /// Number of 128-doc postings blocks.
    pub block_count: u32,
}

/// Block-Max WAND metadata entry for one 128-doc postings block.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BlockDirEntry {
    /// Largest `doc_id` in this block.
    pub max_doc_id: u32,
    /// Maximum `tf` in this block.
    pub max_tf: u16,
    /// Minimum `doc_len` (`>= 1`) in this block.
    pub min_dl: u32,
    /// Byte length including trailing CRC32C.
    pub byte_len: u32,
    /// Absolute byte offset in segment file.
    pub abs_off: u64,
    /// Number of postings in this block.
    pub count: u32,
}

/// Selects body chunk index vs title index inside a `Bm25Segment`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldKind {
    /// Body chunks field (postings keyed by dense chunk `doc_id`).
    Body = 0,
    /// Page titles field (postings keyed directly by page `dense_slot`).
    Title = 1,
}
impl FieldKind {
    /// Zero-based index (`0` = Body, `1` = Title).
    #[must_use]
    pub const fn idx(self) -> usize {
        self as usize
    }
}

/// Per-field corpus document counts and total token lengths.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FieldCounts {
    /// Total indexed documents in this field.
    pub docs: u32,
    /// Static public-world documents in this field.
    pub public_docs: u32,
    /// Sum of token lengths across all documents.
    pub total_len: u64,
    /// Sum of token lengths across public-world documents.
    pub public_len: u64,
}
impl FieldCounts {
    pub(crate) fn add(&mut self, d: u32, l: u64, is_pub: bool) {
        (self.docs, self.total_len) = (self.docs + d, self.total_len + l);
        if is_pub {
            (self.public_docs, self.public_len) = (self.public_docs + d, self.public_len + l);
        }
    }
    pub(crate) fn sub(&mut self, d: u32, l: u64, is_pub: bool) {
        (self.docs, self.total_len) = (
            self.docs.saturating_sub(d),
            self.total_len.saturating_sub(l),
        );
        if is_pub {
            self.public_docs = self.public_docs.saturating_sub(d);
            self.public_len = self.public_len.saturating_sub(l);
        }
    }
    pub(crate) const fn pick(self, use_pub: bool) -> (u32, u64) {
        if use_pub {
            (self.public_docs, self.public_len)
        } else {
            (self.docs, self.total_len)
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct FenceEntry(String, u64, u32);

/// Parsed `GBBM2502` segment metadata footer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SegmentHeader {
    /// Schema version.
    pub version: u32,
    /// Watermark epoch `E_c`.
    pub epoch: u64,
    /// Body chunk counts and token-length totals.
    pub body: FieldCounts,
    /// Page title counts and token-length totals.
    pub title: FieldCounts,
    /// Number of `SlotSummary` rows.
    pub num_slots: u32,
    /// Total segment file length on disk.
    pub file_len: u64,
    pub(crate) regions: [(u64, u64); 5],
}
impl SegmentHeader {
    /// Returns `FieldCounts` for `field`.
    #[must_use]
    pub const fn counts(&self, field: FieldKind) -> FieldCounts {
        match field {
            FieldKind::Body => self.body,
            FieldKind::Title => self.title,
        }
    }
    fn read_footer(file: &File, actual_len: u64) -> Res<Self> {
        if actual_len < FOOTER_TAIL as u64 {
            return Err(IndexError::rebuilding("truncated seg"));
        }
        let tail = read_at_vec(file, actual_len - FOOTER_TAIL as u64, FOOTER_TAIL)?;
        let flen = u32_le(&tail, 0) as usize;
        if &tail[4..12] != SEGMENT_MAGIC
            || !(4..=4096).contains(&flen)
            || (flen + FOOTER_TAIL) as u64 > actual_len
        {
            return Err(IndexError::rebuilding("invalid bm25.seg footer"));
        }
        let body_end = actual_len - FOOTER_TAIL as u64 - flen as u64;
        let mut hdr: Self = open_lz4(&read_at_vec(file, body_end, flen)?, "corrupt footer CRC32C")?;
        if hdr.version != SEGMENT_VERSION
            || hdr.file_len != body_end
            || hdr
                .regions
                .iter()
                .any(|&(o, l)| o.checked_add(l).is_none_or(|e| e > body_end))
        {
            return Err(IndexError::rebuilding("invalid bm25.seg region"));
        }
        let mut sorted: Vec<(u64, u64)> = hdr.regions.into_iter().filter(|&(_, l)| l > 0).collect();
        sorted.sort_unstable();
        if sorted.windows(2).any(|w| w[0].0 + w[0].1 > w[1].0) {
            return Err(IndexError::rebuilding("overlapping bm25.seg regions"));
        }
        hdr.file_len = actual_len;
        Ok(hdr)
    }
}

/// Immutable pure-safe `GBBM2502` reader using `FileExt::read_at` and lazy per-block CRC32C.
#[derive(Debug)]
pub struct Bm25Segment {
    path: PathBuf,
    file: File,
    /// Verified header metadata.
    pub header: SegmentHeader,
    fence: Vec<FenceEntry>,
    page_cache: [Mutex<PageCacheShard>; PAGE_CACHE_SHARDS],
}

impl Bm25Segment {
    /// Reads and validates the `CURRENT` manifest inside `dir`.
    pub fn read_current_manifest(dir: &Path) -> Res<Option<CurrentManifest>> {
        let path = dir.join(CURRENT_MANIFEST_FILE);
        let f = match open_readonly_nofollow(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        if f.metadata()?.len() > MAX_CURRENT_BYTES {
            return Err(IndexError::rebuilding("CURRENT exceeds size cap"));
        }
        let mut raw = Vec::new();
        f.take(MAX_CURRENT_BYTES + 1).read_to_end(&mut raw)?;
        if raw.len() as u64 > MAX_CURRENT_BYTES {
            return Err(IndexError::rebuilding("CURRENT exceeds size cap"));
        }
        let m: CurrentManifest = serde_json::from_slice(&raw)
            .map_err(|e| IndexError::rebuilding(format!("corrupt CURRENT: {e}")))?;
        if m.version != SEGMENT_VERSION
            || m.segment_file.is_empty()
            || m.segment_file == "."
            || m.segment_file.contains(['/', '\\'])
            || m.segment_file.contains("..")
        {
            return Err(IndexError::rebuilding("invalid CURRENT manifest"));
        }
        Ok(Some(m))
    }
    /// Fast cold open reading ONLY the footer and fence table (no upfront full-file SHA-256).
    pub fn open(path: &Path, expected_epoch: Option<u64>) -> Res<Self> {
        let file = open_readonly_nofollow(path).map_err(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                IndexError::rebuilding("missing seg")
            } else {
                e.into()
            }
        })?;
        let header = SegmentHeader::read_footer(&file, file.metadata()?.len())?;
        if expected_epoch.is_some_and(|exp| header.epoch != exp) {
            return Err(IndexError::rebuilding("seg epoch mismatch"));
        }
        let (fo, fl) = header.regions[REG_FENCE];
        if fl > MAX_LZ4_DECODE_BYTES as u64 {
            return Err(IndexError::rebuilding("fence OOB"));
        }
        let fence: Vec<FenceEntry> = open_lz4(
            &read_at_vec(&file, fo, fl as usize)?,
            "corrupt fence CRC32C",
        )?;
        Ok(Self {
            path: path.to_path_buf(),
            file,
            header,
            fence,
            page_cache: std::array::from_fn(|_| Mutex::new((0, Vec::new()))),
        })
    }
    /// Returns the filesystem path of this segment file.
    pub fn path(&self) -> &Path {
        &self.path
    }
    /// Evicts OS page cache (`fadvise DontNeed`) and the internal 64-shard CRC-verified page cache.
    pub fn evict_page_cache(&self) -> io::Result<()> {
        for shard in &self.page_cache {
            let mut c = shard
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            (c.0, c.1) = (0, Vec::new());
        }
        #[cfg(target_os = "linux")]
        rustix::fs::fadvise(&self.file, 0, None, rustix::fs::Advice::DontNeed)
            .map_err(io::Error::from)?;
        Ok(())
    }
    /// Reads one body `DocRecord` with lazy per-page CRC32C verification.
    pub fn doc_at(&self, doc_id: u32) -> Res<DocRecord> {
        if doc_id >= self.header.body.docs {
            return Err(IndexError::rebuilding("doc_id OOB"));
        }
        let mut r = [0_u8; DOC_REC_LEN];
        self.read_paged(REG_DOCS, DOC_REC_LEN, doc_id as usize, &mut r)?;
        let lp = u32_le(&r, 12);
        Ok(DocRecord {
            chunk_id: u64_le(&r, 0),
            dense_slot: u32_le(&r, 8),
            doc_len: lp & LEN_MASK,
            is_public_world: (lp & PUBLIC_BIT) != 0,
        })
    }
    /// Binary-searches the sorted paged `SlotSummary` table for `dense_slot`.
    pub fn slot_summary(&self, dense_slot: u32) -> Res<Option<SlotSummary>> {
        let (mut lo, mut hi) = (0_usize, self.header.num_slots as usize);
        while lo < hi {
            let (mid, mut r) = (lo + (hi - lo) / 2, [0_u8; SLOT_REC_LEN]);
            self.read_paged(REG_SLOTS, SLOT_REC_LEN, mid, &mut r)?;
            let tp = u32_le(&r, 16);
            let row = SlotSummary {
                dense_slot: u32_le(&r, 0),
                chunk_count: u32_le(&r, 4),
                total_doc_len: u64_le(&r, 8),
                title_doc_len: tp & LEN_MASK,
                min_doc_id: u32_le(&r, 20),
                max_doc_id: u32_le(&r, 24),
                is_public_world: (tp & PUBLIC_BIT) != 0,
            };
            match row.dense_slot.cmp(&dense_slot) {
                Ordering::Equal => return Ok(Some(row)),
                Ordering::Less => lo = mid + 1,
                Ordering::Greater => hi = mid,
            }
        }
        Ok(None)
    }
    fn read_paged(&self, reg: usize, rl: usize, idx: usize, out: &mut [u8]) -> Res<()> {
        let ((off, len), full) = (self.header.regions[reg], (DOC_PAGE_ENTRIES * rl + 4) as u64);
        let page_idx = idx / DOC_PAGE_ENTRIES;
        let (poff, slot) = (off + page_idx as u64 * full, idx % DOC_PAGE_ENTRIES);
        let plen = (off + len).saturating_sub(poff).min(full) as usize;
        let end = (slot + 1) * rl;
        if plen < 4 + end {
            return Err(IndexError::rebuilding("truncated paged block"));
        }
        let key = (reg, poff);
        let shard = &self.page_cache[page_cache_shard(reg, page_idx)];
        {
            let cache = shard
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some((_, page)) = cache.1.iter().find(|(k, _)| *k == key) {
                if page.len() < end {
                    return Err(IndexError::rebuilding("truncated paged block"));
                }
                out.copy_from_slice(&page[slot * rl..end]);
                return Ok(());
            }
        }
        // Perform pread + CRC32C strictly outside any shard lock.
        let mut raw = read_at_vec(&self.file, poff, plen)?;
        let dl = verify_crc(&raw, "corrupt paged CRC32C")?.len();
        raw.truncate(dl);
        if raw.len() < end {
            return Err(IndexError::rebuilding("truncated paged block"));
        }
        out.copy_from_slice(&raw[slot * rl..end]);
        let page: Arc<[u8]> = Arc::from(raw.into_boxed_slice());
        let mut cache = shard
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !cache.1.iter().any(|(k, _)| *k == key) {
            if cache.1.len() < PAGE_CACHE_SLOTS_PER_SHARD {
                cache.1.push((key, page));
            } else {
                let s = cache.0 % PAGE_CACHE_SLOTS_PER_SHARD;
                cache.0 = cache.0.wrapping_add(1);
                cache.1[s] = (key, page);
            }
        }
        Ok(())
    }
    /// Looks up one term via RAM fence binary search + lazy CRC32C on one 64-term block.
    pub fn lookup_term(&self, field: FieldKind, term: &str) -> Res<Option<TermMeta>> {
        let key = field_key(field, term);
        let idx = self.fence.partition_point(|f| f.0.as_str() <= key.as_str());
        if idx == 0 {
            return Ok(None);
        }
        let fe = &self.fence[idx - 1];
        let (doff, dlen) = self.header.regions[REG_DICT];
        if fe.1.checked_add(u64::from(fe.2)).is_none_or(|e| e > dlen)
            || (fe.2 as usize) > MAX_LZ4_DECODE_BYTES
        {
            return Err(IndexError::rebuilding("dict block OOB"));
        }
        let raw = read_at_vec(&self.file, doff + fe.1, fe.2 as usize)?;
        let blk: TermBlock = open_lz4(&raw, "corrupt dict CRC32C")?;
        Ok(blk
            .binary_search_by(|(t, _)| t.as_str().cmp(key.as_str()))
            .ok()
            .map(|i| blk[i].1))
    }
    /// Reads and CRC32C-verifies the Block-Max WAND block directory for one term.
    pub fn read_block_dir(&self, _field: FieldKind, meta: &TermMeta) -> Res<Vec<BlockDirEntry>> {
        let ((poff, plen), n) = (self.header.regions[REG_POST], meta.block_count as usize);
        let pend = poff + plen;
        let bad = || IndexError::rebuilding("block_dir OOB");
        if meta.block_count != meta.df_total.div_ceil(POSTINGS_BLOCK_DOCS as u32) {
            return Err(bad());
        }
        let dir_bytes = n
            .checked_mul(BLOCK_DIR_LEN)
            .and_then(|x| x.checked_add(4))
            .ok_or_else(bad)?;
        let dir_abs = poff.checked_add(meta.postings_rel_off).ok_or_else(bad)?;
        let mut off = dir_abs
            .checked_add(dir_bytes as u64)
            .filter(|&e| e <= pend && dir_bytes <= MAX_LZ4_DECODE_BYTES)
            .ok_or_else(bad)?;
        let buf = read_at_vec(&self.file, dir_abs, dir_bytes)?;
        let data = verify_crc(&buf, "corrupt block_dir CRC32C")?;
        let (mut out, mut rem) = (Vec::with_capacity(n), meta.df_total);
        for bi in 0..n {
            let p = bi * BLOCK_DIR_LEN;
            let (byte_len, count) = (u32_le(data, p + 10), rem.min(POSTINGS_BLOCK_DOCS as u32));
            let next_off = off
                .checked_add(u64::from(byte_len))
                .filter(|&e| e <= pend && (byte_len as usize) <= MAX_LZ4_DECODE_BYTES)
                .ok_or_else(bad)?;
            rem -= count;
            out.push(BlockDirEntry {
                max_doc_id: u32_le(data, p),
                max_tf: u16_le(data, p + 4),
                min_dl: u32_le(data, p + 6).max(1),
                byte_len,
                abs_off: off,
                count,
            });
            off = next_off;
        }
        Ok(out)
    }
    /// Reads, CRC32C-verifies, and varint-decodes one 128-doc postings block into `out`.
    pub fn decode_postings_block(
        &self,
        entry: &BlockDirEntry,
        out: &mut Vec<(u32, u16, u32)>,
    ) -> Res<()> {
        out.clear();
        let buf = read_at_vec(&self.file, entry.abs_off, entry.byte_len as usize)?;
        let data = verify_crc(&buf, "corrupt postings CRC32C")?;
        let (mut pos, mut prev) = (0_usize, 0_u32);
        for i in 0..entry.count {
            let d = read_var_u32(data, &mut pos)?;
            prev = if i == 0 { d } else { prev.saturating_add(d) };
            out.push((
                prev,
                read_var_u32(data, &mut pos)?.min(u32::from(u16::MAX)) as u16,
                read_var_u32(data, &mut pos)?.max(1),
            ));
        }
        Ok(())
    }
    /// Full offline integrity check (streaming SHA-256 on open FD + every CRC32C block).
    pub fn verify_integrity(&self, m: &CurrentManifest) -> Res<SegmentIntegrityReport> {
        let file_len = self.file.metadata()?.len();
        if m.version != SEGMENT_VERSION || m.epoch != self.header.epoch || file_len != m.file_len {
            return Err(IndexError::corrupt("manifest header/file_len mismatch"));
        }
        let fatal = |e: IndexError| IndexError::corrupt(e.to_string());
        let (mut h, mut pos, mut buf) = (Sha256::new(), 0_u64, vec![0_u8; 256 * 1024]);
        while pos < file_len {
            let n = (file_len - pos).min(buf.len() as u64) as usize;
            self.file
                .read_exact_at(&mut buf[..n], pos)
                .map_err(|e| IndexError::corrupt(e.to_string()))?;
            h.update(&buf[..n]);
            pos += n as u64;
        }
        let sha256 = hex_lower(&h.finalize());
        if sha256 != m.sha256 {
            return Err(IndexError::corrupt("SHA-256 mismatch"));
        }
        let mut blocks_verified = 2_u64;
        for (reg, rl) in [(REG_DOCS, DOC_REC_LEN), (REG_SLOTS, SLOT_REC_LEN)] {
            let ((ro, rlen), full, mut p) = (
                self.header.regions[reg],
                (DOC_PAGE_ENTRIES * rl + 4) as u64,
                0_u64,
            );
            while p < rlen {
                let raw = read_at_vec(&self.file, ro + p, (rlen - p).min(full) as usize)
                    .map_err(fatal)?;
                verify_crc(&raw, "paged CRC32C").map_err(fatal)?;
                (p, blocks_verified) = (p + raw.len() as u64, blocks_verified + 1);
            }
        }
        let ((doff, dlen), mut tmp) = (
            self.header.regions[REG_DICT],
            Vec::with_capacity(POSTINGS_BLOCK_DOCS),
        );
        for fe in &self.fence {
            if fe.1.checked_add(u64::from(fe.2)).is_none_or(|e| e > dlen)
                || (fe.2 as usize) > MAX_LZ4_DECODE_BYTES
            {
                return Err(IndexError::corrupt("dict block OOB"));
            }
            let raw = read_at_vec(&self.file, doff + fe.1, fe.2 as usize).map_err(fatal)?;
            let blk: TermBlock = open_lz4(&raw, "dict CRC32C").map_err(fatal)?;
            blocks_verified += 1;
            for (_, meta) in blk {
                let dirs = self.read_block_dir(FieldKind::Body, &meta).map_err(fatal)?;
                blocks_verified += 1 + dirs.len() as u64;
                for d in &dirs {
                    self.decode_postings_block(d, &mut tmp).map_err(fatal)?;
                }
            }
        }
        Ok(SegmentIntegrityReport {
            segment_file: m.segment_file.clone(),
            epoch: self.header.epoch,
            file_len,
            sha256,
            blocks_verified,
            num_docs: self.header.body.docs,
            num_title_docs: self.header.title.docs,
        })
    }
}

/// Options for streaming `SegmentBuilder`.
#[derive(Debug, Clone, Copy)]
pub struct SegmentBuildOptions {
    /// Max in-memory posting run bytes before spilling a sorted run (default 12 MiB).
    pub run_budget_bytes: usize,
}
impl Default for SegmentBuildOptions {
    fn default() -> Self {
        Self {
            run_budget_bytes: DEFAULT_RUN_BUDGET_BYTES,
        }
    }
}
struct TempDirGuard(PathBuf);
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn flush_paged(w: &mut impl Write, buf: &mut Vec<u8>) -> Res<()> {
    if !buf.is_empty() {
        w.write_all(buf)?;
        w.write_all(&crc32c(buf).to_le_bytes())?;
        buf.clear();
    }
    Ok(())
}
#[derive(Clone, Default)]
struct CancelGuard {
    flag: Option<Arc<AtomicBool>>,
    deadline: Option<Instant>,
}
impl CancelGuard {
    #[inline]
    fn check(&self) -> Res<()> {
        if self
            .flag
            .as_ref()
            .is_some_and(|f| f.load(AtomicOrdering::Acquire))
            || self.deadline.is_some_and(|d| Instant::now() >= d)
        {
            return Err(IndexError::Cancelled);
        }
        Ok(())
    }
}
struct RunAcc {
    tmp: PathBuf,
    budget: usize,
    approx: usize,
    docs_seen: u32,
    cancel: CancelGuard,
    map: BTreeMap<String, Vec<(u32, u16, u32)>>,
    runs: Vec<PathBuf>,
    tf: HashMap<String, u16>,
}
impl RunAcc {
    fn new(tmp: PathBuf, budget: usize) -> Self {
        Self {
            tmp,
            budget: budget.max(4096),
            approx: 0,
            docs_seen: 0,
            cancel: CancelGuard::default(),
            map: BTreeMap::new(),
            runs: Vec::new(),
            tf: HashMap::new(),
        }
    }
    fn add_doc(&mut self, field: FieldKind, doc_id: u32, is_pub: bool, text: &str) -> Res<u32> {
        self.docs_seen = self.docs_seen.wrapping_add(1);
        if self.docs_seen.trailing_zeros() >= 8 {
            self.cancel.check()?;
        }
        self.tf.clear();
        let toks = tokenize_text(text);
        let dl = (toks.len() as u32).min(LEN_MASK);
        for tok in toks {
            let t = self.tf.entry(tok).or_insert(0);
            *t = t.saturating_add(1);
        }
        let (dp, dl_nz) = (doc_id | if is_pub { PUBLIC_BIT } else { 0 }, dl.max(1));
        for (raw, tf) in self.tf.drain() {
            let list = self.map.entry(field_key(field, &raw)).or_insert_with(|| {
                self.approx += 96 + raw.len();
                Vec::new()
            });
            list.push((dp, tf, dl_nz));
            self.approx += 16;
        }
        if self.approx >= self.budget {
            self.spill()?;
        }
        Ok(dl)
    }
    fn spill(&mut self) -> Res<()> {
        if self.map.is_empty() {
            return Ok(());
        }
        let path = self.tmp.join(format!("run_{:05}.bin", self.runs.len()));
        self.cancel.check()?;
        let mut w = BufWriter::with_capacity(128 * 1024, create_file_0600(&path)?);
        let mut enc = Vec::with_capacity(1024);
        for (ti, (term, mut list)) in std::mem::take(&mut self.map).into_iter().enumerate() {
            if ti.trailing_zeros() >= 8 {
                self.cancel.check()?;
            }
            list.sort_unstable_by_key(|&(dp, _, _)| dp & LEN_MASK);
            enc.clear();
            let (mut prev, mut df_pub) = (0_u32, 0_u32);
            for (i, &(dp, tf, dl)) in list.iter().enumerate() {
                let doc = dp & LEN_MASK;
                df_pub += u32::from((dp & PUBLIC_BIT) != 0);
                write_posting(
                    &mut enc,
                    if i == 0 { doc } else { doc - prev },
                    u32::from(tf),
                    dl,
                );
                prev = doc;
            }
            write_run_rec(&mut w, term.as_bytes(), list.len() as u32, df_pub, &enc)?;
        }
        w.flush()?;
        self.runs.push(path);
        self.approx = 0;
        Ok(())
    }
    fn merge_into(
        mut self,
        post_w: &mut impl Write,
    ) -> Res<(Vec<u8>, PathBuf, u64, u64, u32, u32)> {
        self.spill()?;
        let (runs_spilled, mut extra) = (self.runs.len() as u32, 0_u32);
        while self.runs.len() > MAX_MERGE_FANIN {
            extra += 1;
            let prev = std::mem::take(&mut self.runs);
            let mut next = Vec::with_capacity(prev.len().div_ceil(MAX_MERGE_FANIN));
            for (ci, chunk) in prev.chunks(MAX_MERGE_FANIN).enumerate() {
                if chunk.len() == 1 {
                    next.push(chunk[0].clone());
                    continue;
                }
                let out_p = self.tmp.join(format!("mrun_{extra}_{ci:04}.bin"));
                let mut w = BufWriter::with_capacity(128 * 1024, create_file_0600(&out_p)?);
                let (mut enc, mut prev_d, mut first) = (Vec::new(), 0_u32, true);
                kway_merge_runs(chunk, &self.cancel, |ev| {
                    match ev {
                        MergeEv::Post(d, tf, dl) => {
                            write_posting(&mut enc, if first { d } else { d - prev_d }, tf, dl);
                            (prev_d, first) = (d, false);
                        }
                        MergeEv::End(term, df_t, df_p) => {
                            write_run_rec(&mut w, term, df_t, df_p, &enc)?;
                            enc.clear();
                            first = true;
                        }
                    }
                    Ok(())
                })?;
                w.flush()?;
                next.push(out_p);
            }
            self.runs = next;
        }
        let dict = self.tmp.join("dict.tmp");
        let mut dw = BufWriter::with_capacity(128 * 1024, create_file_0600(&dict)?);
        let (mut doff, mut poff, mut fence) = (0_u64, 0_u64, Vec::new());
        let (mut blk, mut dir, mut blocks, mut cur) = (
            Vec::with_capacity(TERM_BLOCK_SIZE),
            Vec::new(),
            Vec::new(),
            Vec::new(),
        );
        let (mut n, mut prev, mut md, mut mtf, mut mdl, mut ttf, mut tdl) =
            (0_usize, 0_u32, 0_u32, 0_u16, u32::MAX, 0_u16, u32::MAX);
        kway_merge_runs(&self.runs, &self.cancel, |ev| {
            match ev {
                MergeEv::Post(doc, tf_r, dl_r) => {
                    let (tf, dl) = (tf_r.min(u32::from(u16::MAX)) as u16, dl_r.max(1));
                    write_posting(
                        &mut cur,
                        if n == 0 { doc } else { doc - prev },
                        u32::from(tf),
                        dl,
                    );
                    (prev, n, md, mtf, mdl, ttf, tdl) = (
                        doc,
                        n + 1,
                        doc,
                        mtf.max(tf),
                        mdl.min(dl),
                        ttf.max(tf),
                        tdl.min(dl),
                    );
                    if n == POSTINGS_BLOCK_DOCS {
                        close_blk(&mut dir, &mut blocks, &mut cur, md, mtf, mdl);
                        (n, md, mtf, mdl) = (0, 0, 0, u32::MAX);
                    }
                }
                MergeEv::End(term, df_total, df_public) => {
                    if n > 0 {
                        close_blk(&mut dir, &mut blocks, &mut cur, md, mtf, mdl);
                    }
                    dir.extend_from_slice(&crc32c(&dir).to_le_bytes());
                    let postings_rel_off = poff;
                    post_w.write_all(&dir)?;
                    post_w.write_all(&blocks)?;
                    poff += (dir.len() + blocks.len()) as u64;
                    blk.push((
                        String::from_utf8_lossy(term).into_owned(),
                        TermMeta {
                            df_total,
                            df_public,
                            max_tf: ttf,
                            min_dl: tdl.max(1),
                            postings_rel_off,
                            block_count: df_total.div_ceil(POSTINGS_BLOCK_DOCS as u32),
                        },
                    ));
                    if blk.len() == TERM_BLOCK_SIZE {
                        flush_dict(&mut dw, &mut doff, &mut fence, &mut blk)?;
                    }
                    dir.clear();
                    blocks.clear();
                    cur.clear();
                    (n, prev, md, mtf, mdl, ttf, tdl) = (0, 0, 0, 0, u32::MAX, 0, u32::MAX);
                }
            }
            Ok(())
        })?;
        flush_dict(&mut dw, &mut doff, &mut fence, &mut blk)?;
        dw.flush()?;
        Ok((
            seal_lz4(&fence)?,
            dict,
            doff,
            poff,
            runs_spilled,
            extra + u32::from(runs_spilled > 0),
        ))
    }
}
fn write_posting(out: &mut Vec<u8>, d: u32, tf: u32, dl: u32) {
    write_var_u32(out, d);
    write_var_u32(out, tf);
    write_var_u32(out, dl);
}
fn write_run_rec(w: &mut impl Write, term: &[u8], df_t: u32, df_p: u32, enc: &[u8]) -> Res<()> {
    w.write_all(&(term.len() as u16).to_le_bytes())?;
    w.write_all(term)?;
    for v in [df_t, df_p, enc.len() as u32] {
        w.write_all(&v.to_le_bytes())?;
    }
    w.write_all(enc)?;
    Ok(())
}
enum MergeEv<'a> {
    Post(u32, u32, u32),
    End(&'a [u8], u32, u32),
}
fn kway_merge_runs(
    runs: &[PathBuf],
    cancel: &CancelGuard,
    mut on: impl FnMut(MergeEv<'_>) -> Res<()>,
) -> Res<()> {
    let (mut rrs, mut heads, mut heap) = (
        Vec::with_capacity(runs.len()),
        Vec::with_capacity(runs.len()),
        BinaryHeap::new(),
    );
    for (i, p) in runs.iter().enumerate() {
        let mut r = BufReader::with_capacity(32 * 1024, File::open(p)?);
        let rec = read_run_head(&mut r)?;
        if let Some((ref t, _, _, _)) = rec {
            heap.push(Reverse((t.clone(), i)));
        }
        rrs.push(r);
        heads.push(rec);
    }
    let (mut act, mut raw, mut tbuf, mut terms_seen) = (Vec::new(), Vec::new(), Vec::new(), 0_u32);
    while let Some(Reverse((term, fi))) = heap.pop() {
        terms_seen = terms_seen.wrapping_add(1);
        if terms_seen.trailing_zeros() >= 8 {
            cancel.check()?;
        }
        act.clear();
        act.push(fi);
        tbuf.clear();
        while heap.peek().is_some_and(|Reverse((t, _))| *t == term) {
            act.push(heap.pop().expect("peek").0.1);
        }
        act.sort_unstable();
        let (sort_t, mut df_t, mut df_p) =
            (act.len() > 1 && term.first() == Some(&1), 0_u32, 0_u32);
        for &ri in &act {
            let (_, cnt, df_pub, plen) = heads[ri].take().expect("active");
            (df_t, df_p) = (df_t + cnt, df_p + df_pub);
            raw.resize(plen as usize, 0);
            rrs[ri].read_exact(&mut raw)?;
            let (mut pos, mut rp) = (0_usize, 0_u32);
            for i in 0..cnt {
                let d = read_var_u32(&raw, &mut pos)?;
                rp = if i == 0 { d } else { rp + d };
                let (tf, dl) = (read_var_u32(&raw, &mut pos)?, read_var_u32(&raw, &mut pos)?);
                if sort_t {
                    tbuf.push((rp, tf, dl));
                } else {
                    on(MergeEv::Post(rp, tf, dl))?;
                }
            }
            heads[ri] = read_run_head(&mut rrs[ri])?;
            if let Some((ref nt, _, _, _)) = heads[ri] {
                heap.push(Reverse((nt.clone(), ri)));
            }
        }
        if sort_t {
            tbuf.sort_unstable_by_key(|&(d, _, _)| d);
            for &(d, tf, dl) in &tbuf {
                on(MergeEv::Post(d, tf, dl))?;
            }
        }
        on(MergeEv::End(&term, df_t, df_p))?;
    }
    drop(rrs);
    for old in runs {
        let _ = fs::remove_file(old);
    }
    Ok(())
}
fn read_run_head(r: &mut BufReader<File>) -> Res<Option<RunHead>> {
    let mut lb = [0_u8; 2];
    match r.read_exact(&mut lb) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    let (mut term, mut m) = (vec![0_u8; u16::from_le_bytes(lb) as usize], [0_u8; 12]);
    r.read_exact(&mut term)?;
    r.read_exact(&mut m)?;
    Ok(Some((term, u32_le(&m, 0), u32_le(&m, 4), u32_le(&m, 8))))
}
fn flush_dict(
    dw: &mut BufWriter<File>,
    doff: &mut u64,
    fence: &mut Vec<FenceEntry>,
    blk: &mut TermBlock,
) -> Res<()> {
    if !blk.is_empty() {
        let raw = seal_lz4(blk)?;
        dw.write_all(&raw)?;
        fence.push(FenceEntry(blk[0].0.clone(), *doff, raw.len() as u32));
        *doff += raw.len() as u64;
        blk.clear();
    }
    Ok(())
}
fn close_blk(
    dir: &mut Vec<u8>,
    blocks: &mut Vec<u8>,
    cur: &mut Vec<u8>,
    md: u32,
    mtf: u16,
    mdl: u32,
) {
    cur.extend_from_slice(&crc32c(cur).to_le_bytes());
    dir.extend_from_slice(&md.to_le_bytes());
    dir.extend_from_slice(&mtf.to_le_bytes());
    dir.extend_from_slice(&mdl.max(1).to_le_bytes());
    dir.extend_from_slice(&(cur.len() as u32).to_le_bytes());
    blocks.extend_from_slice(cur);
    cur.clear();
}

/// Streaming external-sort builder for `GBBM2502` segments (Condition 1 bounded PSS).
pub struct SegmentBuilder {
    out_dir: PathBuf,
    _work: TempDirGuard,
    seg_p: PathBuf,
    hw: HashWriter<BufWriter<File>>,
    docs_buf: Vec<u8>,
    acc: RunAcc,
    slots: HashMap<u32, SlotSummary>,
    body_counts: FieldCounts,
    title_counts: FieldCounts,
}
impl SegmentBuilder {
    /// Creates a new streaming segment builder targeting `out_dir`.
    pub fn new(out_dir: impl AsRef<Path>, opts: SegmentBuildOptions) -> Res<Self> {
        let out_dir = out_dir.as_ref().to_path_buf();
        create_dir_0700(&out_dir)?;
        let ns = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let seq = BUILD_SEQ.fetch_add(1, AtomicOrdering::Relaxed);
        let tmp = out_dir.join(format!(".bm25-build-{}-{ns}-{seq}", std::process::id()));
        create_dir_0700(&tmp)?;
        let seg_p = tmp.join("seg.tmp");
        Ok(Self {
            out_dir,
            hw: HashWriter(
                BufWriter::with_capacity(256 * 1024, create_file_0600(&seg_p)?),
                Sha256::new(),
                0,
            ),
            seg_p,
            docs_buf: Vec::with_capacity(DOC_PAGE_ENTRIES * DOC_REC_LEN),
            acc: RunAcc::new(tmp.clone(), opts.run_budget_bytes),
            _work: TempDirGuard(tmp),
            slots: HashMap::new(),
            body_counts: FieldCounts::default(),
            title_counts: FieldCounts::default(),
        })
    }
    /// Attaches a cooperative cancellation flag and/or deadline (checked per run/spill/merge).
    #[must_use]
    pub fn with_cancel(
        mut self,
        flag: Option<Arc<AtomicBool>>,
        deadline: Option<Instant>,
    ) -> Self {
        self.acc.cancel = CancelGuard { flag, deadline };
        self
    }
    fn slot_mut(&mut self, dense_slot: u32, is_public_world: bool) -> &mut SlotSummary {
        let s = self.slots.entry(dense_slot).or_insert(SlotSummary {
            dense_slot,
            ..SlotSummary::default()
        });
        s.is_public_world = is_public_world;
        s
    }
    /// Streams one page title into the title field (keyed directly by `dense_slot`).
    pub fn add_title(&mut self, dense_slot: u32, is_public: bool, title: &str) -> Res<u32> {
        if dense_slot >= PUBLIC_BIT {
            return Err(IndexError::invalid_argument(
                "dense_slot",
                "exceeds 31-bit segment doc limit",
            ));
        }
        let dl = self
            .acc
            .add_doc(FieldKind::Title, dense_slot, is_public, title)?;
        self.title_counts.add(1, u64::from(dl), is_public);
        self.slot_mut(dense_slot, is_public).title_doc_len = dl;
        Ok(dl)
    }
    /// Streams one body chunk into the body field.
    pub fn add_chunk(
        &mut self,
        chunk_id: u64,
        dense_slot: u32,
        is_public: bool,
        text: &str,
    ) -> Res<u32> {
        let doc_id = self.body_counts.docs;
        if doc_id >= PUBLIC_BIT {
            return Err(IndexError::invalid_argument(
                "doc_id",
                "exceeds 31-bit segment doc limit",
            ));
        }
        let dl = self.acc.add_doc(FieldKind::Body, doc_id, is_public, text)?;
        self.docs_buf.extend_from_slice(&chunk_id.to_le_bytes());
        for v in [dense_slot, dl | if is_public { PUBLIC_BIT } else { 0 }] {
            self.docs_buf.extend_from_slice(&v.to_le_bytes());
        }
        if self.docs_buf.len() >= DOC_PAGE_ENTRIES * DOC_REC_LEN {
            flush_paged(&mut self.hw, &mut self.docs_buf)?;
        }
        self.body_counts.add(1, u64::from(dl), is_public);
        let s = self.slot_mut(dense_slot, is_public);
        if s.chunk_count == 0 {
            (s.min_doc_id, s.max_doc_id) = (doc_id, doc_id);
        } else {
            (s.min_doc_id, s.max_doc_id) = (s.min_doc_id.min(doc_id), s.max_doc_id.max(doc_id));
        }
        (s.chunk_count, s.total_doc_len) = (s.chunk_count + 1, s.total_doc_len + u64::from(dl));
        Ok(dl)
    }
    /// Merges runs, streams `bm25-<epoch>.seg` with SHA-256, fsyncs, and optionally writes `CURRENT`.
    pub fn finish(mut self, epoch: u64, publish_current: bool) -> Res<SegmentBuildReceipt> {
        self.acc.cancel.check()?;
        flush_paged(&mut self.hw, &mut self.docs_buf)?;
        let docs_len = self.hw.2;
        let mut slots: Vec<SlotSummary> = self.slots.into_values().collect();
        slots.sort_unstable_by_key(|s| s.dense_slot);
        let (num_slots, mut sbuf) = (
            slots.len() as u32,
            Vec::with_capacity(DOC_PAGE_ENTRIES * SLOT_REC_LEN),
        );
        for s in &slots {
            let tp = (s.title_doc_len & LEN_MASK) | if s.is_public_world { PUBLIC_BIT } else { 0 };
            for v in [s.dense_slot, s.chunk_count] {
                sbuf.extend_from_slice(&v.to_le_bytes());
            }
            sbuf.extend_from_slice(&s.total_doc_len.to_le_bytes());
            for v in [tp, s.min_doc_id, s.max_doc_id] {
                sbuf.extend_from_slice(&v.to_le_bytes());
            }
            if sbuf.len() >= DOC_PAGE_ENTRIES * SLOT_REC_LEN {
                flush_paged(&mut self.hw, &mut sbuf)?;
            }
        }
        flush_paged(&mut self.hw, &mut sbuf)?;
        drop((slots, sbuf));
        let post_off = self.hw.2;
        let cancel = self.acc.cancel.clone();
        let (fence, dict_p, dict_len, post_len, runs_spilled, merge_passes) =
            self.acc.merge_into(&mut self.hw)?;
        cancel.check()?;
        let dict_off = self.hw.2;
        io::copy(&mut File::open(&dict_p)?, &mut self.hw)?;
        let fence_off = self.hw.2;
        self.hw.write_all(&fence)?;
        let body_end = self.hw.2;
        let regions = [
            (0, docs_len),
            (docs_len, post_off - docs_len),
            (post_off, post_len),
            (dict_off, dict_len),
            (fence_off, fence.len() as u64),
        ];
        let footer = seal_lz4(&SegmentHeader {
            version: SEGMENT_VERSION,
            epoch,
            body: self.body_counts,
            title: self.title_counts,
            num_slots,
            file_len: body_end,
            regions,
        })?;
        self.hw.write_all(&footer)?;
        self.hw.write_all(&(footer.len() as u32).to_le_bytes())?;
        self.hw.write_all(SEGMENT_MAGIC)?;
        self.hw.flush()?;
        let (file_len, sha256) = (self.hw.2, hex_lower(&self.hw.1.finalize()));
        if let Err(e) = self
            .hw
            .0
            .into_inner()
            .map_err(|e| IndexError::io(e.to_string()))?
            .sync_all()
            && !gbrain_next_storage::is_durability_unsupported(&e)
        {
            return Err(e.into());
        }
        let ns = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let seq = BUILD_SEQ.fetch_add(1, AtomicOrdering::Relaxed);
        cancel.check()?;
        let segment_file = format!("bm25-{epoch:020}-{}-{ns}-{seq}.seg", std::process::id());
        fs::rename(&self.seg_p, self.out_dir.join(&segment_file))?;
        sync_dir(&self.out_dir)?;
        let manifest = CurrentManifest {
            version: SEGMENT_VERSION,
            segment_file,
            epoch,
            file_len,
            sha256,
        };
        if publish_current {
            let bytes =
                serde_json::to_vec_pretty(&manifest).map_err(|e| IndexError::io(e.to_string()))?;
            atomic_write_0600(
                &self.out_dir,
                &self.out_dir.join(CURRENT_MANIFEST_FILE),
                &bytes,
            )?;
            sync_dir(&self.out_dir)?;
        }
        Ok(SegmentBuildReceipt {
            manifest,
            num_docs: self.body_counts.docs,
            num_public_docs: self.body_counts.public_docs,
            num_title_docs: self.title_counts.docs,
            runs_spilled,
            merge_passes,
        })
    }
}
fn read_at_vec(file: &File, offset: u64, len: usize) -> Res<Vec<u8>> {
    let mut buf = vec![0_u8; len];
    file.read_exact_at(&mut buf, offset).map_err(|e| {
        if e.kind() == io::ErrorKind::UnexpectedEof {
            IndexError::rebuilding("unexpected EOF in bm25.seg")
        } else {
            e.into()
        }
    })?;
    Ok(buf)
}
fn write_var_u32(out: &mut Vec<u8>, mut v: u32) {
    while v >= 0x80 {
        out.push(((v as u8) & 0x7f) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}
fn read_var_u32(buf: &[u8], pos: &mut usize) -> Res<u32> {
    let (mut out, mut shift) = (0_u32, 0_u32);
    loop {
        if *pos >= buf.len() || shift >= 35 {
            return Err(IndexError::rebuilding("corrupt varint"));
        }
        let b = buf[*pos];
        *pos += 1;
        out |= u32::from(b & 0x7f) << shift;
        if (b & 0x80) == 0 {
            return Ok(out);
        }
        shift += 7;
    }
}
fn u16_le(b: &[u8], o: usize) -> u16 {
    u16::from_le_bytes([b[o], b[o + 1]])
}
fn u32_le(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes(b[o..o + 4].try_into().expect("4B"))
}
fn u64_le(b: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(b[o..o + 8].try_into().expect("8B"))
}
fn hex_lower(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(s, "{b:02x}");
    }
    s
}
