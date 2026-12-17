//! Exact Okapi BM25 (`k1 = 1.2`, `b = 0.75`) over Block-Max WAND postings + micro-segments
//! with exact Condition 2 tombstone `N`/`avgdl`/`df` adjustment, static public-world remote IDF
//! (`a11 F1`), bounded 4-signal keyless RRF fusion, and canonical `W186` alias-fanout.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use gbrain_next_domain::{
    AccessScope, ChunkId, PageId, PageSlug, SafeText, SourceNamespace, TrustCaller, normalize_alias,
};
use gbrain_next_storage::{
    ALIASES, CHUNKS, ChunkRow, PAGE_BODIES, hydrate_body_range, hydrate_body_section,
};
use redb::{ReadTransaction, ReadableTable};
use serde::{Deserialize, Serialize};

use crate::acl::QueryAclFilter;
use crate::error::IndexError;
use crate::segment::{BlockDirEntry, Bm25Segment, FieldCounts, FieldKind, TermMeta};
use crate::tokenize::{matches_all_phrases, parse_query, tokenize_text};

/// Standard Okapi BM25 term-frequency saturation parameter.
pub const BM25_K1: f64 = 1.2;
/// Standard Okapi BM25 document-length normalization parameter.
pub const BM25_B: f64 = 0.75;
const RRF_K: f64 = 60.0;
const W_BODY: f64 = 1.0;
const W_TITLE: f64 = 0.85;
const W_PHRASE: f64 = 1.25;
const W_ALIAS: f64 = 1.10;
const MAX_POOL: usize = 256;
const MAX_PHRASE_HYD: usize = 64;
const MAX_QUERY_TERMS: usize = 128;
const MAX_SEARCH_LIMIT: usize = 1_000;
type Res<T> = Result<T, IndexError>;
type Scored = (u64, u32, f64);

/// Scoring mode: exact BM25 on body chunks or 4-signal bounded keyless RRF fusion.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchMode {
    /// Exact Okapi BM25 on body chunks.
    Bm25Only,
    /// Four-signal bounded keyless RRF fusion.
    #[default]
    KeylessHybrid,
}

/// Boolean query combination mode.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatchMode {
    /// Union matching via Block-Max WAND.
    #[default]
    Or,
    /// Intersection matching requiring all terms.
    And,
}

/// Search query parameters (`AccessScope` is passed separately and is never optional).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchRequest {
    /// Query text (may contain quoted exact phrases).
    pub query: String,
    /// Maximum hits to return.
    pub limit: usize,
    /// Scoring mode.
    pub mode: SearchMode,
    /// Boolean term combination mode.
    pub match_mode: MatchMode,
    /// Optional exact source filter.
    pub source_filter: Option<SourceNamespace>,
    /// Optional page type filter.
    pub type_filter: Option<SafeText>,
    /// Additional explicit exact phrases.
    pub exact_phrases: Vec<String>,
    /// Whether to hydrate chunk snippets from `PAGE_BODIES`.
    pub hydrate_snippets: bool,
}
impl SearchRequest {
    /// Creates a default `KeylessHybrid` search request.
    #[must_use]
    pub fn new(query: impl Into<String>, limit: usize) -> Self {
        Self {
            query: query.into(),
            limit: limit.max(1),
            mode: SearchMode::KeylessHybrid,
            match_mode: MatchMode::Or,
            source_filter: None,
            type_filter: None,
            exact_phrases: Vec::new(),
            hydrate_snippets: true,
        }
    }
    /// Creates an exact `Bm25Only` search request.
    #[must_use]
    pub fn bm25(query: impl Into<String>, limit: usize) -> Self {
        Self {
            mode: SearchMode::Bm25Only,
            ..Self::new(query, limit)
        }
    }
}

/// Per-hit attribution of bounded keyless signals.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct SignalAttribution {
    /// Body BM25 score if matched.
    pub body_bm25: Option<f64>,
    /// Title BM25 score if matched.
    pub title_bm25: Option<f64>,
    /// True iff all exact phrases verified in hydrated text.
    pub exact_phrase_matched: bool,
    /// True iff matched via canonical `W186` alias-fanout.
    pub alias_matched: bool,
}

/// One authorized search hit returned by `LexicalIndex::search`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchHit {
    /// Stable page id.
    pub page_id: PageId,
    /// Dense slot inside the store.
    pub dense_slot: u32,
    /// Best matched body chunk id.
    pub chunk_id: Option<ChunkId>,
    /// Matched section id inside `PAGE_BODIES`.
    pub section_id: Option<u16>,
    /// Owning source namespace.
    pub source_id: SourceNamespace,
    /// Normalized page slug.
    pub slug: PageSlug,
    /// Page title.
    pub title: SafeText,
    /// Page type tag.
    pub page_type: SafeText,
    /// Final ranking score.
    pub score: f64,
    /// Hydrated chunk/section snippet.
    pub snippet: String,
    /// Per-signal attribution.
    pub signals: SignalAttribution,
}

/// Execution telemetry and honesty metadata returned alongside hits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchMeta {
    /// Exact pinned snapshot epoch.
    pub epoch: u64,
    /// True iff static public-world remote IDF was used.
    pub used_public_world_idf: bool,
    /// Sections decompressed via `lz4_flex`.
    pub sections_decompressed: u64,
    /// `PAGE_BODIES` blobs read.
    pub body_reads: u64,
    /// True iff canonical `W186` alias matched >1 authorized page.
    pub alias_collision: bool,
    /// Count of authorized pages matched via alias-fanout.
    pub alias_match_count: usize,
    /// Block-Max WAND postings blocks skipped.
    pub wand_blocks_skipped: u64,
    /// Optional degraded notice string.
    pub degraded_notice: Option<String>,
}

/// Full response returned by `LexicalIndex::search`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchResponse {
    /// Authorized ranked hits.
    pub hits: Vec<SearchHit>,
    /// Execution and honesty metadata.
    pub meta: SearchMeta,
}

#[derive(Debug, Clone)]
pub(crate) struct EpochMicroDelta {
    pub epoch: u64,
    pub mutated_slots: Vec<u32>,
    pub upserted_pages: Vec<EpochPageDelta>,
    pub approx_log_bytes: u64,
    pub chunk_count: u64,
}

#[derive(Debug, Clone)]
pub(crate) struct EpochPageDelta {
    pub dense_slot: u32,
    pub is_public_world: bool,
    pub title: String,
    pub chunks: Vec<(u64, String)>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct MicroShard {
    pub epoch: u64,
    pub docs: [Vec<(u64, u32, u32, bool)>; 2],
    pub post: [HashMap<String, Vec<(u32, u16)>>; 2],
    pub stats: Vec<(u32, bool, u32, u64, u32)>,
}
impl MicroShard {
    fn add(&mut self, fi: usize, id: u64, slot: u32, pub_w: bool, text: &str) -> u32 {
        let (did, toks) = (self.docs[fi].len() as u32, tokenize_text(text));
        let dl = toks.len() as u32;
        self.docs[fi].push((id, slot, dl, pub_w));
        let mut tfs: HashMap<String, u16> = HashMap::new();
        for tok in toks {
            let t = tfs.entry(tok).or_insert(0);
            *t = t.saturating_add(1);
        }
        for (term, tf) in tfs {
            self.post[fi].entry(term).or_default().push((did, tf));
        }
        dl
    }
    fn from_delta(d: &EpochMicroDelta) -> Self {
        let mut sh = Self {
            epoch: d.epoch,
            ..Self::default()
        };
        let mut last_idx: HashMap<u32, usize> = HashMap::with_capacity(d.upserted_pages.len());
        for (i, p) in d.upserted_pages.iter().enumerate() {
            last_idx.insert(p.dense_slot, i);
        }
        for (i, p) in d.upserted_pages.iter().enumerate() {
            if last_idx.get(&p.dense_slot) != Some(&i) {
                continue;
            }
            let (s, ip) = (p.dense_slot, p.is_public_world);
            let tdl = sh.add(1, u64::from(s), s, ip, &p.title);
            let bdl: u64 = p
                .chunks
                .iter()
                .map(|(c, t)| u64::from(sh.add(0, *c, s, ip, t)))
                .sum();
            sh.stats.push((s, ip, p.chunks.len() as u32, bdl, tdl));
        }
        sh
    }
}
#[derive(Debug, Clone, Default)]
pub(crate) struct MicroOverlay {
    pub shards: Vec<Arc<MicroShard>>,
    pub latest_epoch: HashMap<u32, Option<u64>>,
    pub slot_counts: HashMap<u32, (bool, u32, u64, u32)>,
    pub counts: [FieldCounts; 2],
}
impl MicroOverlay {
    pub fn from_deltas(deltas: &[Arc<EpochMicroDelta>]) -> Self {
        Self::default().extend_with(deltas)
    }
    pub fn extend_with(&self, deltas: &[Arc<EpochMicroDelta>]) -> Self {
        let mut ov = self.clone();
        for d in deltas {
            for &s in &d.mutated_slots {
                ov.drop_slot(s);
                ov.latest_epoch.insert(s, None);
            }
            if d.upserted_pages.is_empty() {
                continue;
            }
            let sh = Arc::new(MicroShard::from_delta(d));
            for &(s, ip, bc, bdl, tdl) in &sh.stats {
                ov.drop_slot(s);
                ov.counts[0].add(bc, bdl, ip);
                ov.counts[1].add(1, u64::from(tdl), ip);
                ov.slot_counts.insert(s, (ip, bc, bdl, tdl));
                ov.latest_epoch.insert(s, Some(sh.epoch));
            }
            ov.shards.push(sh);
        }
        ov
    }
    fn drop_slot(&mut self, s: u32) {
        if let Some((ip, bc, bdl, tdl)) = self.slot_counts.remove(&s) {
            self.counts[0].sub(bc, bdl, ip);
            self.counts[1].sub(1, u64::from(tdl), ip);
        }
    }
    #[inline]
    fn is_live(&self, slot: u32, ep: u64) -> bool {
        self.latest_epoch.get(&slot) == Some(&Some(ep))
    }
    fn term_df(&self, fi: usize, term: &str) -> (u32, u32) {
        let (mut tot, mut pub_c) = (0_u32, 0_u32);
        for sh in &self.shards {
            if let Some(list) = sh.post[fi].get(term) {
                for &(did, _) in list {
                    let (_, slot, _, is_pub) = sh.docs[fi][did as usize];
                    if self.is_live(slot, sh.epoch) {
                        (tot, pub_c) = (tot + 1, pub_c + u32::from(is_pub));
                    }
                }
            }
        }
        (tot, pub_c)
    }
}

#[derive(Debug, Clone, Default)]
pub(crate) struct BaseTombstoneStats {
    pub tombstoned_slots: HashSet<u32>,
    pub dead: [FieldCounts; 2],
    body_ranges: Vec<(u32, u32)>,
    slots_sorted: Vec<u32>,
}
impl BaseTombstoneStats {
    fn add_slot(&mut self, seg: &Bm25Segment, slot: u32) -> Res<()> {
        if !self.tombstoned_slots.contains(&slot)
            && let Some(s) = seg.slot_summary(slot)?
        {
            self.tombstoned_slots.insert(slot);
            self.dead[0].add(s.chunk_count, s.total_doc_len, s.is_public_world);
            self.dead[1].add(1, u64::from(s.title_doc_len), s.is_public_world);
            self.slots_sorted.push(slot);
            if s.chunk_count > 0 {
                self.body_ranges.push((s.min_doc_id, s.max_doc_id));
            }
        }
        Ok(())
    }
    fn normalize_ranges(&mut self) {
        self.slots_sorted.sort_unstable();
        self.body_ranges.sort_unstable();
        let mut merged: Vec<(u32, u32)> = Vec::with_capacity(self.body_ranges.len());
        for (lo, hi) in self.body_ranges.drain(..) {
            if let Some(last) = merged.last_mut()
                && lo <= last.1.saturating_add(1)
            {
                last.1 = last.1.max(hi);
            } else {
                merged.push((lo, hi));
            }
        }
        self.body_ranges = merged;
    }
    pub fn compute(base: Option<&Bm25Segment>, candidates: HashSet<u32>) -> Res<Self> {
        let mut out = Self::default();
        if let Some(seg) = base {
            for slot in candidates {
                out.add_slot(seg, slot)?;
            }
            out.normalize_ranges();
        }
        Ok(out)
    }
    pub fn extend_with(&self, base: Option<&Bm25Segment>, slots: &[u32]) -> Res<Self> {
        let Some(seg) = base else {
            return Ok(Self::default());
        };
        let mut out = self.clone();
        let before = out.tombstoned_slots.len();
        for &slot in slots {
            out.add_slot(seg, slot)?;
        }
        if out.tombstoned_slots.len() > before {
            out.normalize_ranges();
        }
        Ok(out)
    }
    #[inline]
    pub fn is_tombstoned(&self, slot: u32) -> bool {
        self.tombstoned_slots.contains(&slot)
    }
    fn overlaps_block(&self, f: FieldKind, lo: u32, hi: u32) -> bool {
        match f {
            FieldKind::Body => {
                let i = self.body_ranges.partition_point(|&(_, r_hi)| r_hi < lo);
                self.body_ranges.get(i).is_some_and(|&(r_lo, _)| r_lo <= hi)
            }
            FieldKind::Title => {
                let i = self.slots_sorted.partition_point(|&s| s < lo);
                self.slots_sorted.get(i).is_some_and(|&s| s <= hi)
            }
        }
    }
}

/// Computes Lucene-style non-negative BM25 IDF: `ln(1 + (N - df + 0.5) / (df + 0.5))`.
#[inline]
pub fn bm25_idf(total_docs: f64, df: f64) -> f64 {
    if total_docs <= 0.0 || df <= 0.0 {
        0.0
    } else {
        (1.0 + ((total_docs - df + 0.5).max(0.0)) / (df + 0.5)).ln()
    }
}

/// Computes single-term Okapi BM25 contribution (`k1 = 1.2`, `b = 0.75`).
#[inline]
pub fn bm25_term_score(idf: f64, tf: u16, doc_len: u32, avgdl: f64) -> f64 {
    if tf == 0 || idf <= 0.0 {
        return 0.0;
    }
    let (tf_f, dl_f, avg) = (f64::from(tf), f64::from(doc_len.max(1)), avgdl.max(1.0));
    idf * (tf_f * (BM25_K1 + 1.0)) / (tf_f + BM25_K1 * (1.0 - BM25_B + BM25_B * (dl_f / avg)))
}
struct Cursor<'a> {
    seg: &'a Bm25Segment,
    dirs: Vec<BlockDirEntry>,
    bi: usize,
    dec: Vec<(u32, u16, u32)>,
    ii: usize,
    doc: u32,
    tf: u16,
    dl: u32,
    idf: f64,
    max_s: f64,
    skipped: u64,
}
impl<'a> Cursor<'a> {
    fn open(seg: &'a Bm25Segment, f: FieldKind, m: &TermMeta, idf: f64, avg: f64) -> Res<Self> {
        let mut c = Self {
            seg,
            dirs: seg.read_block_dir(f, m)?,
            bi: 0,
            dec: Vec::with_capacity(128),
            ii: 0,
            doc: u32::MAX,
            tf: 0,
            dl: 1,
            idf,
            max_s: bm25_term_score(idf, m.max_tf, m.min_dl, avg),
            skipped: 0,
        };
        c.load(0)?;
        Ok(c)
    }
    fn load(&mut self, mut bi: usize) -> Res<()> {
        while bi < self.dirs.len() {
            self.bi = bi;
            self.seg
                .decode_postings_block(&self.dirs[bi], &mut self.dec)?;
            if let Some(&(d, t, l)) = self.dec.first() {
                (self.ii, self.doc, self.tf, self.dl) = (0, d, t, l);
                return Ok(());
            }
            bi += 1;
        }
        self.doc = u32::MAX;
        Ok(())
    }
    fn at(&mut self, ii: usize) -> Res<()> {
        if let Some(&(d, t, l)) = self.dec.get(ii) {
            (self.ii, self.doc, self.tf, self.dl) = (ii, d, t, l);
            Ok(())
        } else {
            self.load(self.bi + 1)
        }
    }
    fn next(&mut self) -> Res<()> {
        if self.doc == u32::MAX {
            Ok(())
        } else {
            self.at(self.ii + 1)
        }
    }
    fn seek(&mut self, target: u32) -> Res<()> {
        if self.doc >= target {
            return Ok(());
        }
        if target > self.dirs[self.bi].max_doc_id {
            let mut nb = self.bi + 1;
            while nb < self.dirs.len() && self.dirs[nb].max_doc_id < target {
                nb += 1;
                self.skipped += 1;
            }
            self.load(nb)?;
            if self.doc == u32::MAX {
                return Ok(());
            }
        }
        let step = self.dec[self.ii..].partition_point(|&(d, _, _)| d < target);
        self.at(self.ii + step)
    }
    fn block_info(&self, doc_id: u32, avg: f64) -> (f64, u32) {
        let bi = self.bi + self.dirs[self.bi..].partition_point(|d| d.max_doc_id < doc_id);
        self.dirs.get(bi).map_or((0.0, u32::MAX), |d| {
            (
                bm25_term_score(self.idf, d.max_tf, d.min_dl, avg),
                d.max_doc_id,
            )
        })
    }
}
pub(crate) struct PinnedSearchInput<'a> {
    pub rx: &'a ReadTransaction,
    pub epoch: u64,
    pub base_seg: Option<&'a Bm25Segment>,
    pub micro: &'a MicroOverlay,
    pub tombstones: &'a BaseTombstoneStats,
    pub acl_filter: &'a QueryAclFilter<'a>,
    pub req: &'a SearchRequest,
    pub scope: &'a AccessScope,
    pub degraded_notice: Option<String>,
}
fn ok_slot(inp: &PinnedSearchInput<'_>, slot: u32) -> bool {
    inp.acl_filter.authorized_meta(slot).is_some_and(|m| {
        inp.req
            .source_filter
            .as_ref()
            .is_none_or(|s| &m.source_id == s)
            && inp
                .req
                .type_filter
                .as_ref()
                .is_none_or(|t| &m.page_type == t)
    })
}
struct Scorer<'a> {
    inp: &'a PinnedSearchInput<'a>,
    f: FieldKind,
    avg: f64,
    cap: usize,
    top: Vec<Scored>,
}
impl Scorer<'_> {
    fn cmp_desc(a: &Scored, b: &Scored) -> Ordering {
        b.2.total_cmp(&a.2)
            .then_with(|| a.0.cmp(&b.0))
            .then_with(|| a.1.cmp(&b.1))
    }
    fn thr(&self) -> f64 {
        if self.top.len() >= self.cap {
            self.top.last().map_or(0.0, |x| x.2)
        } else {
            -1.0
        }
    }
    fn push(&mut self, item: Scored) {
        if self.top.len() >= self.cap
            && Self::cmp_desc(&item, self.top.last().expect("full")) != Ordering::Less
        {
            return;
        }
        let pos = self
            .top
            .binary_search_by(|x| Self::cmp_desc(x, &item))
            .unwrap_or_else(|i| i);
        self.top.insert(pos, item);
        if self.top.len() > self.cap {
            self.top.pop();
        }
    }
    fn accept_base(&mut self, seg: &Bm25Segment, doc_id: u32, score: f64) -> Res<()> {
        if score < self.thr() {
            return Ok(());
        }
        let (cid, slot) = match self.f {
            FieldKind::Body => {
                let r = seg.doc_at(doc_id)?;
                (r.chunk_id, r.dense_slot)
            }
            FieldKind::Title => (u64::from(doc_id), doc_id),
        };
        if !self.inp.tombstones.is_tombstoned(slot) && ok_slot(self.inp, slot) {
            self.push((cid, slot, score));
        }
        Ok(())
    }
    fn run_and(
        &mut self,
        seg: &Bm25Segment,
        req_cs: &mut [Cursor<'_>],
        opt_cs: &mut [Cursor<'_>],
    ) -> Res<()> {
        req_cs.sort_by_key(|c| c.dirs.len());
        while req_cs.iter().all(|c| c.doc != u32::MAX) {
            let (lo, hi) = (
                req_cs.iter().map(|c| c.doc).min().unwrap(),
                req_cs.iter().map(|c| c.doc).max().unwrap(),
            );
            if lo == hi {
                let mut s: f64 = req_cs
                    .iter()
                    .map(|c| bm25_term_score(c.idf, c.tf, c.dl, self.avg))
                    .sum();
                for oc in opt_cs.iter_mut() {
                    if oc.doc < hi {
                        oc.seek(hi)?;
                    }
                    if oc.doc == hi {
                        s += bm25_term_score(oc.idf, oc.tf, oc.dl, self.avg);
                    }
                }
                self.accept_base(seg, hi, s)?;
                for c in req_cs.iter_mut() {
                    c.next()?;
                }
            } else {
                for c in req_cs.iter_mut().filter(|c| c.doc < hi) {
                    c.seek(hi)?;
                }
            }
        }
        Ok(())
    }
    fn run_wand(&mut self, seg: &Bm25Segment, cs: &mut [Cursor<'_>]) -> Res<()> {
        loop {
            cs.sort_by_key(|c| c.doc);
            let active = cs.iter().take_while(|c| c.doc != u32::MAX).count();
            if active == 0 {
                return Ok(());
            }
            let (thr, mut upper) = (self.thr(), 0.0_f64);
            let Some(mut p) = cs[..active].iter().position(|c| {
                upper += c.max_s;
                upper >= thr
            }) else {
                return Ok(());
            };
            let pdoc = cs[p].doc;
            while p + 1 < active && cs[p + 1].doc == pdoc {
                p += 1;
            }
            if thr > 0.0 {
                let (mut bmax, mut bend) = (0.0_f64, u32::MAX);
                for c in &cs[..=p] {
                    let (m, e) = c.block_info(pdoc, self.avg);
                    bmax += m;
                    bend = bend.min(e);
                }
                if bmax < thr {
                    let next_d = bend.saturating_add(1);
                    let jump = if p + 1 < active {
                        next_d.min(cs[p + 1].doc)
                    } else {
                        next_d
                    };
                    let tgt = jump.max(pdoc.saturating_add(1));
                    for c in &mut cs[..=p] {
                        c.seek(tgt)?;
                    }
                    continue;
                }
            }
            if cs[0].doc == pdoc {
                let mut score = 0.0_f64;
                for c in &mut cs[..active] {
                    if c.doc == pdoc {
                        score += bm25_term_score(c.idf, c.tf, c.dl, self.avg);
                        c.next()?;
                    } else {
                        break;
                    }
                }
                self.accept_base(seg, pdoc, score)?;
            } else {
                for c in &mut cs[..p] {
                    if c.doc < pdoc {
                        c.seek(pdoc)?;
                    }
                }
            }
        }
    }
}
fn score_field(
    inp: &PinnedSearchInput<'_>,
    f: FieldKind,
    terms: &[String],
    cap: usize,
    pub_idf: bool,
    required_prefix: usize,
) -> Res<(Vec<Scored>, u64)> {
    if terms.is_empty() {
        return Ok((Vec::new(), 0));
    }
    let fi = f.idx();
    let req_n = required_prefix.min(terms.len());
    let cap = cap.max(1);
    let dead = &inp.tombstones.dead[fi];
    let (bn, bl) = inp
        .base_seg
        .map_or((0, 0), |s| s.header.counts(f).pick(pub_idf));
    let ((dn, dl), (mn, ml)) = (dead.pick(pub_idf), inp.micro.counts[fi].pick(pub_idf));
    let n_docs = f64::from(bn.saturating_sub(dn).saturating_add(mn)).max(1.0);
    let avg = (bl.saturating_sub(dl).saturating_add(ml) as f64 / n_docs).max(1.0);
    let can_priv = inp.acl_filter.can_ever_read_private();
    let mut specs = Vec::with_capacity(terms.len());
    for (ti, term) in terms.iter().enumerate() {
        let is_req = ti < req_n;
        let bm = inp
            .base_seg
            .map(|s| s.lookup_term(f, term))
            .transpose()?
            .flatten();
        let (dt, dp) = match (inp.base_seg, bm.as_ref()) {
            (Some(s), Some(m)) => count_tomb_df(s, f, m, inp.tombstones)?,
            _ => (0, 0),
        };
        let (mt, mp) = inp.micro.term_df(fi, term);
        let total_df = bm
            .map_or(0, |m| m.df_total.saturating_sub(dt))
            .saturating_add(mt);
        let world_df = bm
            .map_or(0, |m| m.df_public.saturating_sub(dp))
            .saturating_add(mp);
        if total_df == 0 || (pub_idf && world_df == 0 && !can_priv) {
            if is_req {
                return Ok((Vec::new(), 0));
            }
            continue;
        }
        let df = if pub_idf { world_df } else { total_df };
        specs.push((
            term.as_str(),
            bm,
            bm25_idf(n_docs, f64::from(df.max(1))),
            is_req,
        ));
    }
    if specs.is_empty() {
        return Ok((Vec::new(), 0));
    }
    let (mut sc, mut skipped) = (
        Scorer {
            inp,
            f,
            avg,
            cap,
            top: Vec::with_capacity(cap.min(256) + 1),
        },
        0_u64,
    );
    if let Some(seg) = inp.base_seg {
        let (mut req_cs, mut opt_cs, mut ok) = (Vec::new(), Vec::new(), true);
        for &(_, bm, idf, is_req) in &specs {
            let Some(m) = bm else {
                if is_req {
                    ok = false;
                    break;
                }
                continue;
            };
            let c = Cursor::open(seg, f, &m, idf, avg)?;
            if c.doc != u32::MAX {
                if is_req {
                    req_cs.push(c);
                } else {
                    opt_cs.push(c);
                }
            } else if is_req {
                ok = false;
                break;
            }
        }
        if ok && (!req_cs.is_empty() || !opt_cs.is_empty()) {
            if req_n > 0 {
                sc.run_and(seg, &mut req_cs, &mut opt_cs)?;
            } else {
                sc.run_wand(seg, &mut opt_cs)?;
            }
            skipped = req_cs.iter().chain(opt_cs.iter()).map(|c| c.skipped).sum();
        }
    }
    if !inp.micro.shards.is_empty() {
        let mut acc: HashMap<(u64, u32), (f64, usize)> = HashMap::new();
        for &(term, _, idf, is_req) in &specs {
            for sh in &inp.micro.shards {
                if let Some(list) = sh.post[fi].get(term) {
                    for &(did, tf) in list {
                        let (cid, slot, dl, _) = sh.docs[fi][did as usize];
                        if inp.micro.is_live(slot, sh.epoch) && ok_slot(inp, slot) {
                            let e = acc.entry((cid, slot)).or_insert((0.0, 0));
                            e.0 += bm25_term_score(idf, tf, dl, avg);
                            if is_req {
                                e.1 += 1;
                            }
                        }
                    }
                }
            }
        }
        for ((cid, slot), (score, req_hits)) in acc {
            if req_n == 0 || req_hits >= req_n {
                sc.push((cid, slot, score));
            }
        }
    }
    Ok((sc.top, skipped))
}
fn count_tomb_df(
    seg: &Bm25Segment,
    f: FieldKind,
    meta: &TermMeta,
    tombs: &BaseTombstoneStats,
) -> Res<(u32, u32)> {
    if tombs.tombstoned_slots.is_empty() {
        return Ok((0, 0));
    }
    let dirs = seg.read_block_dir(f, meta)?;
    let (mut dec, mut dt, mut dp, mut prev_max) = (Vec::with_capacity(128), 0_u32, 0_u32, 0_u32);
    for (bi, d) in dirs.iter().enumerate() {
        let block_lo = if bi == 0 {
            0
        } else {
            prev_max.saturating_add(1)
        };
        prev_max = d.max_doc_id;
        if !tombs.overlaps_block(f, block_lo, d.max_doc_id) {
            continue;
        }
        seg.decode_postings_block(d, &mut dec)?;
        for &(doc_id, _, _) in &dec {
            let is_pub = match f {
                FieldKind::Body => {
                    let r = seg.doc_at(doc_id)?;
                    if !tombs.is_tombstoned(r.dense_slot) {
                        continue;
                    }
                    r.is_public_world
                }
                FieldKind::Title => {
                    if !tombs.is_tombstoned(doc_id) {
                        continue;
                    }
                    seg.slot_summary(doc_id)?.is_some_and(|s| s.is_public_world)
                }
            };
            (dt, dp) = (dt + 1, dp + u32::from(is_pub));
        }
    }
    Ok((dt, dp))
}

#[derive(Default)]
struct Fused {
    slot: u32,
    cid: Option<u64>,
    sec: Option<u16>,
    snippet: String,
    score: f64,
    signals: SignalAttribution,
}
pub(crate) fn execute_pinned_search(inp: PinnedSearchInput<'_>) -> Res<SearchResponse> {
    fn entry(map: &mut HashMap<u32, Fused>, slot: u32) -> &mut Fused {
        map.entry(slot).or_insert_with(|| Fused {
            slot,
            ..Fused::default()
        })
    }
    let parsed = parse_query(&inp.req.query);
    let mut phrases = parsed.phrases;
    for p in &inp.req.exact_phrases {
        let t = p.trim();
        if phrases.len() < 16 && !t.is_empty() && !phrases.iter().any(|x| x == t) {
            phrases.push(t.to_owned());
        }
    }
    let (pub_idf, hybrid) = (
        matches!(inp.scope.caller(), TrustCaller::Remote(_)),
        inp.req.mode == SearchMode::KeylessHybrid,
    );
    let eff_limit = inp.req.limit.clamp(1, MAX_SEARCH_LIMIT);
    let is_and = inp.req.match_mode == MatchMode::And;
    let (mut seen_q, mut qterms, mut boosts) = (HashSet::new(), Vec::new(), Vec::new());
    for p in &phrases {
        for tok in crate::tokenize::tokenize_atomic_required(p, false) {
            if qterms.len() < MAX_QUERY_TERMS && seen_q.insert(tok.clone()) {
                qterms.push(tok);
            }
        }
        boosts.extend(tokenize_text(p));
    }
    if is_and {
        for tok in crate::tokenize::extract_unquoted_atomic_terms(&inp.req.query) {
            if qterms.len() < MAX_QUERY_TERMS && seen_q.insert(tok.clone()) {
                qterms.push(tok);
            }
        }
    }
    let req_terms = qterms.len();
    for tok in boosts.into_iter().chain(parsed.unique_terms) {
        if qterms.len() < MAX_QUERY_TERMS && seen_q.insert(tok.clone()) {
            qterms.push(tok);
        }
    }
    let has_phrases = !phrases.is_empty();
    let pool = if !hybrid && !has_phrases {
        eff_limit
    } else {
        eff_limit
            .saturating_mul(6)
            .clamp(32, MAX_POOL.max(eff_limit))
    };
    let phrase_hyd_cap = MAX_PHRASE_HYD.max(pool);
    let (body, skipped) = score_field(&inp, FieldKind::Body, &qterms, pool, pub_idf, req_terms)?;
    let (titles, aliases, alias_col) = if hybrid && !has_phrases {
        let tc = score_field(&inp, FieldKind::Title, &qterms, pool, pub_idf, req_terms)?.0;
        let (asl, acol) = lookup_aliases(&inp)?;
        (tc, asl, acol)
    } else {
        (Vec::new(), Vec::new(), false)
    };
    let (ch_t, bod_t, mut counts) = (
        inp.rx.open_table(CHUNKS)?,
        inp.rx.open_table(PAGE_BODIES)?,
        (0_u64, 0_u64),
    );
    let hyd_chunk = |cid: u64, slot: u32, counts: &mut (u64, u64)| -> Res<(Option<u16>, String)> {
        let (Some(cg), Some(bg)) = (ch_t.get(cid)?, bod_t.get(slot)?) else {
            return Ok((None, String::new()));
        };
        let cr = ChunkRow::decode(cg.value())?;
        if cr.dense_slot != slot {
            return Ok((None, String::new()));
        }
        let (txt, n_sec) = hydrate_body_range(bg.value(), cr.byte_start, cr.byte_end)?;
        (counts.0, counts.1) = (counts.0 + 1, counts.1 + n_sec as u64);
        Ok((Some(cr.section_id), txt))
    };
    let (mut fused, mut direct, mut b_rk, mut p_rk) =
        (HashMap::<u32, Fused>::new(), Vec::new(), 0_usize, 0_usize);
    for (idx, &(cid, slot, sc)) in body.iter().enumerate() {
        if !hybrid && direct.len() >= eff_limit {
            break;
        }
        let need = (has_phrases && (!hybrid || idx < phrase_hyd_cap))
            || (!hybrid && inp.req.hydrate_snippets);
        let hyd = need
            .then(|| hyd_chunk(cid, slot, &mut counts))
            .transpose()?;
        let ok_p = has_phrases
            && hyd
                .as_ref()
                .is_some_and(|(_, t)| matches_all_phrases(t, &phrases));
        if (has_phrases && !ok_p) || (hybrid && fused.contains_key(&slot)) {
            continue;
        }
        let (sec, snippet) = hyd.unwrap_or_default();
        let signals = SignalAttribution {
            body_bm25: Some(sc),
            exact_phrase_matched: ok_p,
            ..Default::default()
        };
        if hybrid {
            b_rk += 1;
            p_rk += usize::from(ok_p);
            let score = W_BODY / (RRF_K + b_rk as f64)
                + if ok_p {
                    W_PHRASE / (RRF_K + p_rk as f64)
                } else {
                    0.0
                };
            fused.insert(
                slot,
                Fused {
                    slot,
                    cid: Some(cid),
                    sec,
                    snippet,
                    score,
                    signals,
                },
            );
        } else {
            direct.push(Fused {
                slot,
                cid: Some(cid),
                sec,
                snippet,
                score: sc,
                signals,
            });
        }
    }
    let mut ranked = if hybrid {
        for (i, &(_, slot, sc)) in titles.iter().enumerate() {
            let e = entry(&mut fused, slot);
            (e.signals.title_bm25, e.score) =
                (Some(sc), e.score + W_TITLE / (RRF_K + (i + 1) as f64));
        }
        for (i, &slot) in aliases.iter().enumerate() {
            let e = entry(&mut fused, slot);
            (e.signals.alias_matched, e.score) =
                (true, e.score + W_ALIAS / (RRF_K + (i + 1) as f64));
        }
        let mut r: Vec<Fused> = fused.into_values().collect();
        r.sort_by(|a, b| {
            (b.signals
                .exact_phrase_matched
                .cmp(&a.signals.exact_phrase_matched))
            .then_with(|| b.score.total_cmp(&a.score))
            .then_with(|| (a.cid, a.slot).cmp(&(b.cid, b.slot)))
        });
        r.truncate(eff_limit);
        r
    } else {
        direct
    };
    let mut hits = Vec::with_capacity(ranked.len());
    for item in &mut ranked {
        let Some(m) = inp.acl_filter.authorized_meta(item.slot) else {
            continue;
        };
        if inp.req.hydrate_snippets && item.snippet.is_empty() {
            if let Some(cid) = item.cid {
                (item.sec, item.snippet) = hyd_chunk(cid, item.slot, &mut counts)?;
            } else if let Some(bg) = bod_t.get(item.slot)? {
                counts.0 += 1;
                if let Some((span, txt)) = hydrate_body_section(bg.value(), 0)? {
                    counts.1 += 1;
                    (item.sec, item.snippet) = (Some(span.section_id), txt);
                }
            }
        }
        hits.push(SearchHit {
            page_id: m.page_id,
            dense_slot: m.dense_slot,
            chunk_id: item.cid.and_then(|c| ChunkId::new(c).ok()),
            section_id: item.sec,
            source_id: m.source_id.clone(),
            slug: m.slug.clone(),
            title: m.title.clone(),
            page_type: m.page_type.clone(),
            score: item.score,
            snippet: if inp.req.hydrate_snippets {
                std::mem::take(&mut item.snippet)
            } else {
                String::new()
            },
            signals: item.signals,
        });
    }
    Ok(SearchResponse {
        hits,
        meta: SearchMeta {
            epoch: inp.epoch,
            used_public_world_idf: pub_idf,
            sections_decompressed: counts.1,
            body_reads: counts.0,
            alias_collision: alias_col,
            alias_match_count: aliases.len(),
            wand_blocks_skipped: if pub_idf { 0 } else { skipped },
            degraded_notice: inp.degraded_notice,
        },
    })
}
fn lookup_aliases(inp: &PinnedSearchInput<'_>) -> Res<(Vec<u32>, bool)> {
    let raw = inp.req.query.as_str();
    let mut cands: Vec<String> = if inp.req.match_mode == MatchMode::And {
        std::iter::once(raw)
            .map(normalize_alias)
            .filter(|s| !s.is_empty())
            .collect()
    } else {
        std::iter::once(raw)
            .chain(raw.split([',', ';', '\n', '"']))
            .map(normalize_alias)
            .filter(|s| !s.is_empty())
            .collect()
    };
    cands.sort_unstable();
    cands.dedup();
    cands.truncate(MAX_QUERY_TERMS);
    let (tbl, mut matched, mut col) = (inp.rx.open_table(ALIASES)?, Vec::new(), false);
    for a in cands {
        let (pfx, end, mut per) = (
            [a.as_bytes(), &[0]].concat(),
            [a.as_bytes(), &[1]].concat(),
            0_usize,
        );
        for item in tbl.range(pfx.as_slice()..end.as_slice())? {
            let (k, _) = item?;
            let kb = k.value();
            if kb.len() == pfx.len() + 4 {
                let slot = u32::from_be_bytes(kb[pfx.len()..].try_into().expect("4B"));
                if ok_slot(inp, slot)
                    && inp
                        .acl_filter
                        .authorized_meta(slot)
                        .is_some_and(|m| !m.deleted)
                {
                    per += 1;
                    matched.push(slot);
                }
            }
        }
        col |= per > 1;
    }
    matched.sort_unstable();
    matched.dedup();
    Ok((matched, col))
}
