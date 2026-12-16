//! Bounded binary codec, corrupt-varint OOM guards, per-section `lz4_flex` `PAGE_BODIES`
//! compression (`H4` single-section hydration), and byte-ordered composite key helpers.

use std::collections::HashSet;

use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::error::StorageError;

type Res<T> = Result<T, StorageError>;

/// Maximum raw blob size accepted by the decoder (16 MiB).
pub const MAX_DECODE_BLOB_BYTES: usize = 16 * 1024 * 1024;
/// Maximum single string length accepted by the decoder (256 KiB).
pub const MAX_DECODE_STRING_BYTES: usize = 256 * 1024;
/// Maximum vector element count accepted by the decoder.
pub const MAX_DECODE_VEC_ITEMS: usize = 65_536;
/// Maximum independent compressed sections per page body.
pub const MAX_SECTIONS_PER_PAGE: usize = 4_096;
const BODY_BLOB_VERSION: u8 = 1;

/// Contiguous UTF-8 byte span of one page section for `H4` single-section hydration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct SectionSpan {
    /// Section identifier within the page.
    pub section_id: u16,
    /// Inclusive UTF-8 start byte offset.
    pub byte_start: u32,
    /// Exclusive UTF-8 end byte offset.
    pub byte_end: u32,
}

pub(crate) fn encode_json_row<T: Serialize>(value: &T) -> Vec<u8> {
    serde_json::to_vec(value).expect("in-memory row serialization cannot fail")
}

pub(crate) fn decode_json_row<T: DeserializeOwned>(bytes: &[u8], max_bytes: usize) -> Res<T> {
    if bytes.len() > max_bytes {
        return Err(StorageError::corrupt(format!(
            "row len {} > {max_bytes}",
            bytes.len()
        )));
    }
    serde_json::from_slice(bytes).map_err(|e| StorageError::corrupt(format!("row decode: {e}")))
}

#[derive(Debug, Default)]
pub(crate) struct Encoder(Vec<u8>);

impl Encoder {
    pub(crate) fn with_capacity(cap: usize) -> Self {
        Self(Vec::with_capacity(cap))
    }
    pub(crate) fn into_vec(self) -> Vec<u8> {
        self.0
    }
    pub(crate) fn u8(&mut self, v: u8) {
        self.0.push(v);
    }
    pub(crate) fn u16(&mut self, v: u16) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
    pub(crate) fn u32(&mut self, v: u32) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
    pub(crate) fn i64(&mut self, v: i64) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
    pub(crate) fn raw(&mut self, bytes: &[u8]) {
        self.0.extend_from_slice(bytes);
    }

    pub(crate) fn var_u64(&mut self, mut v: u64) {
        loop {
            let mut b = (v & 0x7f) as u8;
            v >>= 7;
            if v != 0 {
                b |= 0x80;
            }
            self.0.push(b);
            if v == 0 {
                break;
            }
        }
    }
    pub(crate) fn var_u32(&mut self, v: u32) {
        self.var_u64(u64::from(v));
    }
}

/// Bounded zero-panic decoder refusing corrupt varints and OOM length prefixes before allocating.
#[derive(Debug)]
pub struct Decoder<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Decoder<'a> {
    /// Creates a bounded decoder over `buf`.
    pub const fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }
    /// Remaining unread bytes.
    pub const fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }
    /// Verifies that every byte in `buf` was consumed.
    pub fn finish(&self) -> Res<()> {
        if self.pos == self.buf.len() {
            Ok(())
        } else {
            Err(StorageError::corrupt("trailing bytes"))
        }
    }
    /// Reads exactly `n` bytes or returns `StoreCorrupt`.
    pub fn read_exact(&mut self, n: usize) -> Res<&'a [u8]> {
        let end = self
            .pos
            .checked_add(n)
            .ok_or_else(|| StorageError::corrupt("offset overflow"))?;
        if end > self.buf.len() {
            return Err(StorageError::corrupt("truncated record"));
        }
        let s = &self.buf[self.pos..end];
        self.pos = end;
        Ok(s)
    }
    fn arr<const N: usize>(&mut self) -> Res<[u8; N]> {
        Ok(self.read_exact(N)?.try_into().expect("len"))
    }
    /// Reads one `u8`.
    pub fn read_u8(&mut self) -> Res<u8> {
        Ok(self.read_exact(1)?[0])
    }
    /// Reads little-endian `u16`.
    pub fn read_u16(&mut self) -> Res<u16> {
        Ok(u16::from_le_bytes(self.arr()?))
    }
    /// Reads little-endian `u32`.
    pub fn read_u32(&mut self) -> Res<u32> {
        Ok(u32::from_le_bytes(self.arr()?))
    }
    /// Reads little-endian `u64`.
    pub fn read_u64(&mut self) -> Res<u64> {
        Ok(u64::from_le_bytes(self.arr()?))
    }
    /// Reads little-endian `i64`.
    pub fn read_i64(&mut self) -> Res<i64> {
        Ok(i64::from_le_bytes(self.arr()?))
    }

    /// Reads a bounded LEB128 `u64`, rejecting overlong or overflowing varints.
    pub fn read_var_u64(&mut self) -> Res<u64> {
        let (mut out, mut shift) = (0_u64, 0_u32);
        for step in 0..10_u8 {
            let b = self.read_u8()?;
            if step == 9 && b > 1 {
                return Err(StorageError::corrupt("u64 varint overflow"));
            }
            out |= u64::from(b & 0x7f) << shift;
            if b & 0x80 == 0 {
                return Ok(out);
            }
            shift += 7;
        }
        Err(StorageError::corrupt("overlong u64 varint"))
    }
    /// Reads a bounded LEB128 `u32`.
    pub fn read_var_u32(&mut self) -> Res<u32> {
        u32::try_from(self.read_var_u64()?)
            .map_err(|_| StorageError::corrupt("u32 varint overflow"))
    }
    /// Reads a length-prefixed slice without allocating past `max_len` or `remaining`.
    pub fn read_bytes_slice(&mut self, max_len: usize) -> Res<&'a [u8]> {
        let len = usize::try_from(self.read_var_u64()?)
            .map_err(|_| StorageError::corrupt("len overflow"))?;
        if len > max_len || len > self.remaining() {
            return Err(StorageError::corrupt("corrupt slice len"));
        }
        self.read_exact(len)
    }
    /// Reads a bounded UTF-8 string.
    pub fn read_string(&mut self, max_len: usize) -> Res<String> {
        std::str::from_utf8(self.read_bytes_slice(max_len)?)
            .map(str::to_owned)
            .map_err(|e| StorageError::corrupt(format!("utf8: {e}")))
    }
    /// Validates a vector length against `max_items` and `remaining` before allocating.
    pub fn read_vec_len(&mut self, max_items: usize, min_bytes: usize) -> Res<usize> {
        let n = usize::try_from(self.read_var_u64()?)
            .map_err(|_| StorageError::corrupt("vec len overflow"))?;
        if n > max_items || n.saturating_mul(min_bytes) > self.remaining() {
            return Err(StorageError::corrupt("corrupt vec len"));
        }
        Ok(n)
    }
}

#[derive(Debug, Clone, Copy)]
struct SectionEntry {
    span: SectionSpan,
    comp_off: usize,
    comp_len: usize,
}

/// Validates and normalizes sections to contiguously partition `0..body.len()`.
pub fn normalize_sections(body: &str, sections: &[SectionSpan]) -> Res<Vec<SectionSpan>> {
    if body.len() > MAX_DECODE_BLOB_BYTES {
        return Err(StorageError::invalid_argument("body", "exceeds cap"));
    }
    let body_len = u32::try_from(body.len())
        .map_err(|_| StorageError::invalid_argument("body", "exceeds u32"))?;
    if sections.is_empty() {
        return Ok(vec![SectionSpan {
            section_id: 0,
            byte_start: 0,
            byte_end: body_len,
        }]);
    }
    if sections.len() > MAX_SECTIONS_PER_PAGE {
        return Err(StorageError::invalid_argument("sections", "exceeds cap"));
    }
    let (mut seen, mut cursor) = (HashSet::with_capacity(sections.len()), 0_u32);
    for s in sections {
        if !seen.insert(s.section_id)
            || s.byte_start != cursor
            || s.byte_end < s.byte_start
            || s.byte_end > body_len
            || !body.is_char_boundary(s.byte_start as usize)
            || !body.is_char_boundary(s.byte_end as usize)
        {
            return Err(StorageError::invalid_argument(
                "sections",
                "invalid contiguous UTF-8 section spans",
            ));
        }
        cursor = s.byte_end;
    }
    if cursor != body_len {
        return Err(StorageError::invalid_argument(
            "sections",
            "trailing body gap",
        ));
    }
    Ok(sections.to_vec())
}

/// Encodes a page body into independently `lz4_flex`-compressed per-section blocks (`H4`).
pub fn encode_body_blob(body: &str, sections: &[SectionSpan]) -> Res<Vec<u8>> {
    let spans = normalize_sections(body, sections)?;
    let blocks: Vec<Vec<u8>> = spans
        .iter()
        .map(|s| {
            lz4_flex::block::compress(&body.as_bytes()[s.byte_start as usize..s.byte_end as usize])
        })
        .collect();
    let total_comp: usize = blocks.iter().map(Vec::len).sum();
    let mut enc = Encoder::with_capacity(16 + spans.len() * 14 + total_comp);
    enc.u8(BODY_BLOB_VERSION);
    enc.var_u32(body.len() as u32);
    enc.var_u32(spans.len() as u32);
    let mut off = 0_u32;
    for (s, c) in spans.iter().zip(&blocks) {
        let clen = u32::try_from(c.len())
            .map_err(|_| StorageError::invalid_argument("body", "section too large"))?;
        enc.u16(s.section_id);
        enc.var_u32(s.byte_start);
        enc.var_u32(s.byte_end);
        enc.var_u32(off);
        enc.var_u32(clen);
        off = off
            .checked_add(clen)
            .ok_or_else(|| StorageError::invalid_argument("body", "offset overflow"))?;
    }
    for c in &blocks {
        enc.raw(c);
    }
    Ok(enc.into_vec())
}

fn parse_body_header(blob: &[u8]) -> Res<(usize, Vec<SectionEntry>, &[u8])> {
    let mut dec = Decoder::new(blob);
    let ver = dec.read_u8()?;
    if ver != BODY_BLOB_VERSION {
        return Err(StorageError::corrupt(format!(
            "unsupported PAGE_BODIES v{ver}"
        )));
    }
    let total_raw = dec.read_var_u32()? as usize;
    if total_raw > MAX_DECODE_BLOB_BYTES {
        return Err(StorageError::corrupt("body raw len > cap"));
    }
    let count = dec.read_vec_len(MAX_SECTIONS_PER_PAGE, 6)?;
    let (mut entries, mut cursor) = (Vec::with_capacity(count), 0_u32);
    for _ in 0..count {
        let (section_id, byte_start, byte_end) =
            (dec.read_u16()?, dec.read_var_u32()?, dec.read_var_u32()?);
        let (comp_off, comp_len) = (dec.read_var_u32()? as usize, dec.read_var_u32()? as usize);
        if byte_start != cursor || byte_end < byte_start || (byte_end as usize) > total_raw {
            return Err(StorageError::corrupt("corrupt section offsets"));
        }
        cursor = byte_end;
        entries.push(SectionEntry {
            span: SectionSpan {
                section_id,
                byte_start,
                byte_end,
            },
            comp_off,
            comp_len,
        });
    }
    if cursor as usize != total_raw {
        return Err(StorageError::corrupt("section spans mismatch body len"));
    }
    let payload = dec.read_exact(dec.remaining())?;
    if entries.iter().any(|e| {
        e.comp_off
            .checked_add(e.comp_len)
            .is_none_or(|end| end > payload.len())
    }) {
        return Err(StorageError::corrupt("compressed slice OOB"));
    }
    Ok((total_raw, entries, payload))
}

fn decompress_section(entry: &SectionEntry, payload: &[u8]) -> Res<String> {
    let raw_len = (entry.span.byte_end - entry.span.byte_start) as usize;
    if raw_len > MAX_DECODE_BLOB_BYTES {
        return Err(StorageError::corrupt("section raw_len > cap"));
    }
    if raw_len == 0 {
        return Ok(String::new());
    }
    let raw = lz4_flex::block::decompress(
        &payload[entry.comp_off..entry.comp_off + entry.comp_len],
        raw_len,
    )
    .map_err(|e| StorageError::corrupt(format!("lz4 decompress: {e}")))?;
    if raw.len() != raw_len {
        return Err(StorageError::corrupt("lz4 len mismatch"));
    }
    String::from_utf8(raw).map_err(|e| StorageError::corrupt(format!("section utf8: {e}")))
}

/// Decompresses ONLY section `section_id` (`H4` single-section hydration).
pub fn hydrate_body_section(blob: &[u8], section_id: u16) -> Res<Option<(SectionSpan, String)>> {
    let (_, entries, payload) = parse_body_header(blob)?;
    entries
        .iter()
        .find(|e| e.span.section_id == section_id)
        .map(|e| Ok((e.span, decompress_section(e, payload)?)))
        .transpose()
}

/// Decompresses ONLY section(s) overlapping `[byte_start, byte_end)` and slices the text.
pub fn hydrate_body_range(blob: &[u8], byte_start: u32, byte_end: u32) -> Res<(String, usize)> {
    let (total_raw, entries, payload) = parse_body_header(blob)?;
    if byte_start > byte_end || (byte_end as usize) > total_raw {
        return Err(StorageError::corrupt("chunk range OOB"));
    }
    if byte_start == byte_end {
        return Ok((String::new(), 0));
    }
    let (mut out, mut count) = (String::with_capacity((byte_end - byte_start) as usize), 0);
    for e in &entries {
        if e.span.byte_end <= byte_start || e.span.byte_start >= byte_end {
            continue;
        }
        let sec = decompress_section(e, payload)?;
        count += 1;
        let rs = byte_start.saturating_sub(e.span.byte_start) as usize;
        let re = (byte_end.min(e.span.byte_end) - e.span.byte_start) as usize;
        out.push_str(
            sec.get(rs..re)
                .ok_or_else(|| StorageError::corrupt("chunk splits UTF-8"))?,
        );
    }
    Ok((out, count))
}

/// Decompresses all sections and returns `(full_body, spans, sections_decompressed)`.
pub fn decode_full_body(blob: &[u8]) -> Res<(String, Vec<SectionSpan>, usize)> {
    let (total_raw, entries, payload) = parse_body_header(blob)?;
    let (mut body, mut spans) = (
        String::with_capacity(total_raw),
        Vec::with_capacity(entries.len()),
    );
    for e in &entries {
        body.push_str(&decompress_section(e, payload)?);
        spans.push(e.span);
    }
    let n = spans.len();
    Ok((body, spans, n))
}

pub(crate) fn join_nul(parts: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::with_capacity(parts.iter().map(|p| p.len() + 1).sum());
    for (i, p) in parts.iter().enumerate() {
        if i > 0 {
            out.push(0);
        }
        out.extend_from_slice(p);
    }
    out
}

/// Builds a byte-ordered `SLUG_INDEX` key: `[source_id, 0x00, slug]`.
pub fn make_slug_key(src: &str, slug: &str) -> Vec<u8> {
    join_nul(&[src.as_bytes(), slug.as_bytes()])
}
pub(crate) fn make_link_key(slot: u32, kind: &str, src: &str, slug: &str) -> Vec<u8> {
    join_nul(&[
        &slot.to_be_bytes(),
        kind.as_bytes(),
        src.as_bytes(),
        slug.as_bytes(),
    ])
}
pub(crate) fn make_backlink_key(src: &str, slug: &str, slot: u32, kind: &str) -> Vec<u8> {
    join_nul(&[
        src.as_bytes(),
        slug.as_bytes(),
        &slot.to_be_bytes(),
        kind.as_bytes(),
    ])
}
pub(crate) fn make_alias_key(norm: &str, slot: u32) -> Vec<u8> {
    join_nul(&[norm.as_bytes(), &slot.to_be_bytes()])
}
pub(crate) fn make_scoped_key(src: &str, id: &str) -> Vec<u8> {
    join_nul(&[src.as_bytes(), id.as_bytes()])
}

/// Computes the exact exclusive lexicographic upper bound for keys starting with `prefix`.
pub fn prefix_upper_bound(prefix: &[u8]) -> Option<Vec<u8>> {
    let idx = prefix.iter().rposition(|&b| b < 0xff)?;
    let mut out = prefix[..=idx].to_vec();
    out[idx] += 1;
    Some(out)
}
