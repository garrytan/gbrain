//! Deterministic Markdown & code directory ingestion (`W32` UTF-8 byte-ordered traversal),
//! `H4` sectioning, CJK-aware chunking, wiki-link extraction, canonical `## Facts` prose fence
//! parsing (distinct from `GST-7000` `M2a-4` tables), and `W34` Axis-1/Axis-2 receipts.

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use gbrain_next_domain::{
    ChunkId, MEMBER_PAGE_PREFIX, MemberId, PageId, PageReaders, PageSlug, Principal, RequestId,
    SafeText, SourceNamespace, TimestampUs, normalize_alias,
};
use gbrain_next_storage::{
    BatchReceipt, BatchReceiptStatus, ChunkWriteInput, ExtractionLedgerRow, ExtractionStatus,
    LinkWriteInput, MAX_BATCH_BYTES, MAX_BATCH_OPS, MAX_SECTIONS_PER_PAGE, PageWriteInput,
    PolicyKey, SectionSpan, SourceManifestRow, WriteBatch, WriteOp, normalize_sections,
};

use sha2::{Digest, Sha256};

use crate::engine::LexicalIndex;
use crate::error::IndexError;
use crate::tokenize::{count_cjk_aware_words, normalize_nfc, tokenize_text};

/// Default target words per body chunk.
pub const DEFAULT_TARGET_CHUNK_WORDS: usize = 350;
/// Default max file size read during directory ingestion (4 MiB).
pub const DEFAULT_MAX_FILE_BYTES: usize = 4 * 1024 * 1024;
/// Default file extensions ingested by `ingest_markdown_dir`.
pub const DEFAULT_INGEST_EXTENSIONS: &[&str] = &[
    "md", "markdown", "txt", "rs", "ts", "tsx", "js", "py", "go", "sql", "toml", "json",
];
type Res<T> = Result<T, IndexError>;

/// Provenance tag separating Markdown `## Facts` prose rows from `GST-7000` `M2a-4` tables.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProseFactOrigin {
    /// Parsed from `<!--- gbrain:facts:begin -->` .. `<!--- gbrain:facts:end -->`.
    MarkdownFactsFence,
}

/// One parsed row from a Markdown `## Facts` prose fence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProseFactRow {
    /// Explicit origin tag (never conflated with `GST-7000` `M2a-4` assertion rows).
    pub origin: ProseFactOrigin,
    /// Owning page slug.
    pub page_slug: PageSlug,
    /// 1-based row number in the Markdown table.
    pub row_num: u32,
    /// Fact claim text (with `~~` strikethrough removed if superseded/forgotten).
    pub claim: String,
    /// Fact kind column.
    pub kind: String,
    /// Confidence column.
    pub confidence: String,
    /// Visibility column.
    pub visibility: String,
    /// Notability column.
    pub notability: String,
    /// Optional `valid_from` date string.
    pub valid_from: Option<String>,
    /// Optional `valid_until` date string.
    pub valid_until: Option<String>,
    /// Source reference column.
    pub source: String,
    /// Context/notes column.
    pub context: String,
    /// False if struck through (`~~...~~`).
    pub active: bool,
    /// Optional superseding row number parsed from `superseded by #N`.
    pub superseded_by: Option<u32>,
    /// True iff struck through with `forgotten:` context.
    pub forgotten: bool,
}

/// Parsed single Markdown or source-code document ready for storage commit.
#[derive(Debug, Clone)]
pub struct ParsedDocument {
    /// Normalized page slug.
    pub slug: PageSlug,
    /// Extracted or fallback title.
    pub title: SafeText,
    /// Page type tag.
    pub page_type: SafeText,
    /// Canonical aliases extracted from frontmatter.
    pub aliases: Vec<SafeText>,
    /// Resolved fail-closed ACL policy.
    pub policy: PolicyKey,
    /// Normalized `H4` section spans.
    pub sections: Vec<SectionSpan>,
    /// Chunk spans `(section_id, byte_start, byte_end, doc_len)`.
    pub chunks: Vec<(u16, u32, u32, u32)>,
    /// Extracted outgoing wiki links.
    pub links: Vec<LinkWriteInput>,
    /// Parsed `## Facts` prose rows.
    pub prose_facts: Vec<ProseFactRow>,
}

/// Options for `ingest_markdown_dir`.
#[derive(Debug, Clone)]
pub struct IngestOptions {
    /// Owning source namespace.
    pub source_id: SourceNamespace,
    /// Unique ingest run id for `W34` batch receipts.
    pub run_id: SafeText,
    /// Optional default ACL policy (defaults to `PolicyKey::public_world(source_id)`).
    pub default_policy: Option<PolicyKey>,
    /// Target CJK-aware words per chunk.
    pub target_chunk_words: usize,
    /// Maximum single-file byte size.
    pub max_file_bytes: usize,
    /// Lowercase file extensions to ingest.
    pub extensions: Vec<String>,
    /// Starting `PageId` value (`>= 1`).
    pub starting_page_id: u64,
    /// Starting `ChunkId` value (`>= 1`).
    pub starting_chunk_id: u64,
    /// Optional explicit UTC microsecond timestamp.
    pub timestamp_us: Option<TimestampUs>,
}

impl IngestOptions {
    /// Creates default ingestion options for `source_id` and `run_id`.
    #[must_use]
    pub fn new(source_id: SourceNamespace, run_id: SafeText) -> Self {
        Self {
            source_id,
            run_id,
            default_policy: None,
            target_chunk_words: DEFAULT_TARGET_CHUNK_WORDS,
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            extensions: DEFAULT_INGEST_EXTENSIONS
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
            starting_page_id: 1,
            starting_chunk_id: 1,
            timestamp_us: None,
        }
    }
}

/// Summary returned by `ingest_markdown_dir`.
#[derive(Debug, Clone)]
pub struct IngestReport {
    /// Ingested source namespace.
    pub source_id: SourceNamespace,
    /// Total originating files discovered (written to `SOURCE_MANIFEST`).
    pub expected_docs: u64,
    /// Successfully extracted and committed files.
    pub extracted_docs: u64,
    /// Files recorded as `ExtractionStatus::Failed` (e.g. non-UTF-8 or oversized).
    pub failed_docs: u64,
    /// Total chunks indexed.
    pub total_chunks: u64,
    /// Total wiki links extracted.
    pub total_links: u64,
    /// All `## Facts` prose rows extracted across files.
    pub prose_facts: Vec<ProseFactRow>,
    /// Final committed epoch after the last batch.
    pub final_epoch: u64,
    /// Next unused `PageId` cursor.
    pub next_page_id: u64,
    /// Next unused `ChunkId` cursor.
    pub next_chunk_id: u64,
}

/// Walks `root_dir` in deterministic UTF-8 byte order (`W32`), parses Markdown/code files
/// into `H4` sections, chunks, wiki links, and `## Facts` rows, and commits `W34`
/// `SOURCE_MANIFEST` + `EXTRACTION_LEDGER` + `BATCH_RECEIPTS` through `index`.
pub fn ingest_markdown_dir(
    index: &LexicalIndex,
    root_dir: impl AsRef<Path>,
    opts: &IngestOptions,
) -> Res<IngestReport> {
    let root = root_dir.as_ref();
    if !root.is_dir() {
        return Err(IndexError::invalid_argument(
            "root_dir",
            format!("not a dir: {}", root.display()),
        ));
    }
    let now = || {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(1, |d| d.as_micros() as i64)
    };
    let ts = match opts.timestamp_us {
        Some(t) => t,
        None => TimestampUs::new(now())?,
    };
    let exts: HashSet<String> = opts
        .extensions
        .iter()
        .map(|e| e.trim_start_matches('.').to_ascii_lowercase())
        .collect();
    let mut files = Vec::new();
    collect_files_sorted(root, root, &exts, &mut files)?;
    files.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
    let (expected_docs, src) = (files.len() as u64, opts.source_id.clone());
    let base_pol = opts
        .default_policy
        .clone()
        .unwrap_or_else(|| PolicyKey::public_world(src.clone()));
    let _ = RequestId::new(format!("ingest-{}-{}", opts.run_id.as_str(), files.len()))?;
    let (max_ops, max_b) = (MAX_BATCH_OPS - 2, (MAX_BATCH_BYTES * 3) / 4);
    let _ingest_guard = index.lock_ingest();
    let (top_page, top_chunk, mut existing) = index.inspect_ingest_state(&src)?;
    let (mut seen, mut next_p, mut next_c) = (
        HashSet::new(),
        opts.starting_page_id.max(top_page + 1),
        opts.starting_chunk_id.max(top_chunk + 1).max(1),
    );
    let (mut extracted_docs, mut failed_docs, mut total_chunks, mut total_links) = (0, 0, 0, 0);
    let (mut final_epoch, mut prose_facts) = (index.epoch(), Vec::new());
    let mk_led = |doc_id, status, detail: Option<&str>| -> Res<WriteOp> {
        let detail = detail.map(SafeText::new).transpose()?;
        Ok(WriteOp::RecordExtractionStatus(ExtractionLedgerRow {
            source_id: src.clone(),
            doc_id,
            status,
            updated_at_us: ts,
            detail,
        }))
    };
    let mut packed: Vec<(Vec<WriteOp>, u32)> = Vec::new();
    let (mut cur_ops, mut cur_items, mut cur_b) = (Vec::new(), 0_u32, 0_usize);
    for (rel, abs) in files {
        let doc_id = SafeText::new(&rel)?;
        let parsed = load_and_parse(&rel, &abs, &src, &base_pol, opts, ts);
        let (op_pair, est_b) = match parsed {
            Ok((body, p)) if seen.insert(p.slug.as_str().to_owned()) => {
                let est = body.len()
                    + p.links.len().saturating_mul(256)
                    + p.chunks.len().saturating_mul(128)
                    + p.aliases.len().saturating_mul(128)
                    + p.sections.len().saturating_mul(128)
                    + 2048;
                if est >= max_b {
                    failed_docs += 1;
                    (
                        vec![mk_led(
                            doc_id,
                            ExtractionStatus::Failed,
                            Some("exceeds_batch_bytes"),
                        )?],
                        512,
                    )
                } else {
                    let page_id = if let Some(&id) = existing.get(p.slug.as_str()) {
                        id
                    } else {
                        let id = PageId::new(next_p)?;
                        next_p += 1;
                        existing.insert(p.slug.as_str().to_owned(), id);
                        id
                    };
                    let mut chunks = Vec::with_capacity(p.chunks.len());
                    for (section_id, byte_start, byte_end, doc_len) in p.chunks {
                        chunks.push(ChunkWriteInput {
                            chunk_id: ChunkId::new(next_c)?,
                            section_id,
                            byte_start,
                            byte_end,
                            doc_len,
                        });
                        next_c += 1;
                    }
                    total_chunks += chunks.len() as u64;
                    total_links += p.links.len() as u64;
                    extracted_docs += 1;
                    prose_facts.extend(p.prose_facts);
                    let member_owner_id = p
                        .slug
                        .as_str()
                        .strip_prefix(MEMBER_PAGE_PREFIX)
                        .and_then(|rest| rest.split('/').next())
                        .and_then(|id| MemberId::new(id).ok());
                    (
                        vec![
                            WriteOp::UpsertPage(Box::new(PageWriteInput {
                                page_id,
                                source_id: src.clone(),
                                member_owner_id,
                                slug: p.slug,
                                title: p.title,
                                page_type: p.page_type,
                                policy: p.policy,
                                effective_date_us: ts,
                                body,
                                sections: p.sections,
                                chunks,
                                links: p.links,
                                aliases: p.aliases,
                            })),
                            mk_led(doc_id, ExtractionStatus::Extracted, None)?,
                        ],
                        est,
                    )
                }
            }
            Ok(_) => {
                failed_docs += 1;
                (
                    vec![mk_led(
                        doc_id,
                        ExtractionStatus::Failed,
                        Some("duplicate_slug"),
                    )?],
                    512,
                )
            }
            Err(why) => {
                failed_docs += 1;
                (
                    vec![mk_led(doc_id, ExtractionStatus::Failed, Some(why))?],
                    512,
                )
            }
        };
        let head_extra = usize::from(packed.is_empty());
        if !cur_ops.is_empty()
            && (cur_ops.len() + op_pair.len() + head_extra > max_ops || cur_b + est_b >= max_b)
        {
            packed.push((std::mem::take(&mut cur_ops), cur_items));
            (cur_items, cur_b) = (0, 0);
        }
        cur_ops.extend(op_pair);
        cur_items += 1;
        cur_b += est_b;
    }
    if !cur_ops.is_empty() || packed.is_empty() {
        packed.push((cur_ops, cur_items));
    }
    let expected_batches = packed.len() as u32;
    for (bi, (mut batch_ops, item_count)) in packed.into_iter().enumerate() {
        if bi == 0 {
            batch_ops.insert(
                0,
                WriteOp::UpdateSourceManifest(SourceManifestRow {
                    source_id: src.clone(),
                    expected_docs,
                    updated_at_us: ts,
                }),
            );
        }
        batch_ops.push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: src.clone(),
            run_id: opts.run_id.clone(),
            batch_index: bi as u32,
            expected_batches,
            item_count,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: ts,
        }));
        let request_id = RequestId::new(format!("ingest-{}-{bi}", opts.run_id.as_str()))?;
        final_epoch = index
            .commit(&WriteBatch {
                request_id,
                ops: batch_ops,
            })?
            .epoch;
        index.record_allocated_ids(next_p.saturating_sub(1), next_c.saturating_sub(1));
    }
    Ok(IngestReport {
        source_id: src,
        expected_docs,
        extracted_docs,
        failed_docs,
        total_chunks,
        total_links,
        prose_facts,
        final_epoch,
        next_page_id: next_p,
        next_chunk_id: next_c,
    })
}

/// Parses one Markdown or source-code document into `H4` sections, chunks, links, and prose facts.
pub fn parse_document(
    rel_path: &str,
    body: &str,
    source_id: &SourceNamespace,
    default_policy: &PolicyKey,
    target_chunk_words: usize,
    now_ts: TimestampUs,
) -> Res<ParsedDocument> {
    let is_md = Path::new(rel_path)
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"));
    let slug = PageSlug::new(strip_md_ext(rel_path))?;
    let (mut policy, mut title, mut page_type, mut aliases) = (
        default_policy.clone(),
        None,
        if is_md { "note" } else { "code" }.to_owned(),
        Vec::new(),
    );
    let (fm_opt, rest_body) = if is_md {
        split_frontmatter(body)
    } else {
        (None, body)
    };
    if let Some(fm) = fm_opt {
        title = fm.title;
        if let Some(pt) = fm.page_type {
            page_type = pt;
        }
        policy.is_private |= fm.is_private;
        policy.owner_only |= fm.owner_only;
        policy.is_derived |= fm.is_derived;
        policy.derived_origin_restricted |= fm.derived_origin_restricted;
        if let Some(readers) = fm.readers {
            policy.page_readers = intersect_readers(policy.page_readers, readers);
        }
        aliases.extend(
            fm.aliases
                .into_iter()
                .filter(|a| !normalize_alias(a).is_empty())
                .filter_map(|a| SafeText::new(a).ok()),
        );
    }
    if let Some(mem) = slug.as_str().strip_prefix(MEMBER_PAGE_PREFIX) {
        let mem_id = mem.split('/').next().unwrap_or(mem);
        let mem_r = raw_member_seg(rel_path)
            .filter(|raw| raw == mem_id && MemberId::new(raw).is_ok())
            .and_then(|id| Principal::normalize(&format!("member:{id}")))
            .map_or(PageReaders::Nobody, |p| PageReaders::AllowList(vec![p]));
        policy.page_readers = intersect_readers(policy.page_readers, mem_r);
    }
    let fallback = || {
        slug.as_str()
            .rsplit('/')
            .next()
            .unwrap_or(slug.as_str())
            .to_owned()
    };
    let res = title
        .or_else(|| is_md.then(|| first_heading(rest_body)).flatten())
        .unwrap_or_else(fallback);
    let title = SafeText::new(if res.trim().is_empty() {
        slug.as_str()
    } else {
        res.trim()
    })?;
    let sections = normalize_sections(body, &split_sections(body, is_md))?;
    let chunks = chunk_sections(body, &sections, target_chunk_words.max(64));
    let (links, prose_facts) = if is_md {
        (
            extract_wiki_links(body, source_id, now_ts),
            parse_facts_fence(body, &slug),
        )
    } else {
        (Vec::new(), Vec::new())
    };
    Ok(ParsedDocument {
        slug,
        title,
        page_type: SafeText::new(page_type)?,
        aliases,
        policy,
        sections,
        chunks,
        links,
        prose_facts,
    })
}

/// Splits Markdown into contiguous UTF-8 byte spans at ATX headings (`#..######`) outside code fences (`H4`).
pub fn parse_markdown_sections(body: &str) -> Vec<SectionSpan> {
    split_sections(body, true)
}
fn split_sections(body: &str, is_md: bool) -> Vec<SectionSpan> {
    const SYMS: &str = "pub fn |fn |pub async fn |async fn |pub struct |struct |pub enum |enum |impl |export function |export async function |function |class |def |func ";
    let (mut starts, mut fence, mut off) = (vec![0_u32], None::<u8>, 0_usize);
    for line in body.split_inclusive('\n') {
        let tr = line.trim_start();
        let boundary = if is_md {
            !step_fence(tr, &mut fence) && fence.is_none() && is_atx_heading(tr)
        } else {
            off - *starts.last().unwrap() as usize >= 256
                && SYMS.split('|').any(|p| tr.starts_with(p))
        };
        if off > 0 && boundary && starts.len() < MAX_SECTIONS_PER_PAGE {
            starts.push(off as u32);
        }
        off += line.len();
    }
    let len = body.len() as u32;
    starts
        .iter()
        .enumerate()
        .map(|(i, &s)| SectionSpan {
            section_id: i as u16,
            byte_start: s,
            byte_end: starts.get(i + 1).copied().unwrap_or(len),
        })
        .collect()
}
fn chunk_sections(
    body: &str,
    sections: &[SectionSpan],
    target: usize,
) -> Vec<(u16, u32, u32, u32)> {
    let mut out = Vec::new();
    let push = |out: &mut Vec<_>, sid: u16, a: usize, b: usize| {
        out.push((
            sid,
            a as u32,
            b as u32,
            tokenize_text(&body[a..b]).len() as u32,
        ));
    };
    for sec in sections {
        let (s0, s1) = (sec.byte_start as usize, sec.byte_end as usize);
        let slice = &body[s0..s1];
        if slice.trim().is_empty() {
            continue;
        }
        if count_cjk_aware_words(slice) <= target {
            push(&mut out, sec.section_id, s0, s1);
            continue;
        }
        let (mut cs, mut cw, mut rel) = (s0, 0_usize, 0_usize);
        for line in slice.split_inclusive('\n') {
            let lw = count_cjk_aware_words(line);
            if cw > 0 && cw + lw > target && s0 + rel > cs {
                push(&mut out, sec.section_id, cs, s0 + rel);
                (cs, cw) = (s0 + rel, 0);
            }
            (cw, rel) = (cw + lw, rel + line.len());
        }
        if s1 > cs {
            push(&mut out, sec.section_id, cs, s1);
        }
    }
    if out.is_empty() && !body.is_empty() {
        push(&mut out, 0, 0, body.len());
    }
    out
}

/// Extracts outgoing `[[target]]` / `[[source:slug#anchor|label]]` wiki links outside code fences.
pub fn extract_wiki_links(
    body: &str,
    default_source: &SourceNamespace,
    now_ts: TimestampUs,
) -> Vec<LinkWriteInput> {
    let (mut links, mut seen, mut fence) = (Vec::new(), HashSet::new(), None::<u8>);
    let lt = SafeText::new("wiki_link").expect("valid");
    for line in body.lines() {
        if step_fence(line.trim_start(), &mut fence) || fence.is_some() {
            continue;
        }
        for seg in line.split('`').step_by(2) {
            let mut rest = seg;
            while let Some(s) = rest.find("[[") {
                rest = &rest[s + 2..];
                let Some(e) = rest.find("]]") else { break };
                let target = rest[..e].split(['|', '#']).next().unwrap_or("").trim();
                rest = &rest[e + 2..];
                let (to_src, raw_sl) = target.split_once(':').map_or_else(
                    || (default_source.clone(), target),
                    |(ns, sl)| {
                        SourceNamespace::new(ns.trim().to_ascii_lowercase())
                            .map_or_else(|_| (default_source.clone(), target), |n| (n, sl.trim()))
                    },
                );
                let norm = strip_md_ext(raw_sl.trim())
                    .to_ascii_lowercase()
                    .replace(' ', "-");
                if let Ok(to_slug) = PageSlug::new(norm.clone())
                    && seen.insert((to_src.as_str().to_owned(), norm))
                {
                    links.push(LinkWriteInput {
                        link_type: lt.clone(),
                        to_source: to_src,
                        to_slug,
                        created_at_us: now_ts,
                    });
                }
            }
        }
    }
    links
}

/// Parses `GBrain`'s canonical `## Facts` prose fence (kept separate from `GST-7000` `M2a-4` tables).
pub fn parse_facts_fence(body: &str, page_slug: &PageSlug) -> Vec<ProseFactRow> {
    let (mut rows, mut fence, mut in_f) = (Vec::new(), None::<u8>, false);
    for tr in body.lines().map(str::trim) {
        if step_fence(tr, &mut fence) || fence.is_some() {
            continue;
        }
        if tr.ends_with("gbrain:facts:begin -->") {
            in_f = true;
            continue;
        }
        if tr.ends_with("gbrain:facts:end -->") {
            in_f = false;
            continue;
        }
        if !in_f || tr.len() < 2 || !tr.starts_with('|') || !tr.ends_with('|') {
            continue;
        }
        let c: Vec<&str> = tr[1..tr.len() - 1].split('|').map(str::trim).collect();
        let Ok(row_num) = c.first().unwrap_or(&"").parse::<u32>() else {
            continue;
        };
        if c.len() < 10 {
            continue;
        }
        let st = c[1].strip_prefix("~~").and_then(|s| s.strip_suffix("~~"));
        let (claim, active, ctx) = (
            st.unwrap_or(c[1]).trim().to_owned(),
            st.is_none(),
            c[9].to_owned(),
        );
        let sup = (!active)
            .then(|| {
                ctx.strip_prefix("superseded by #")?
                    .split_whitespace()
                    .next()?
                    .parse()
                    .ok()
            })
            .flatten();
        rows.push(ProseFactRow {
            origin: ProseFactOrigin::MarkdownFactsFence,
            page_slug: page_slug.clone(),
            row_num,
            claim,
            kind: c[2].into(),
            confidence: c[3].into(),
            visibility: c[4].into(),
            notability: c[5].into(),
            valid_from: (!c[6].is_empty()).then(|| c[6].into()),
            valid_until: (!c[7].is_empty()).then(|| c[7].into()),
            source: c[8].into(),
            forgotten: !active && ctx.starts_with("forgotten:"),
            context: ctx,
            active,
            superseded_by: sup,
        });
    }
    rows
}

#[derive(Default)]
struct Frontmatter {
    title: Option<String>,
    page_type: Option<String>,
    aliases: Vec<String>,
    is_private: bool,
    owner_only: bool,
    is_derived: bool,
    derived_origin_restricted: bool,
    readers: Option<PageReaders>,
}
fn intersect_readers(base: PageReaders, narrow: PageReaders) -> PageReaders {
    match (base, narrow) {
        (PageReaders::Nobody, _) | (_, PageReaders::Nobody) => PageReaders::Nobody,
        (PageReaders::Unrestricted, other) | (other, PageReaders::Unrestricted) => other,
        (PageReaders::AllowList(a), PageReaders::AllowList(b)) => {
            let kept: Vec<_> = a.into_iter().filter(|p| b.contains(p)).collect();
            if kept.is_empty() {
                PageReaders::Nobody
            } else {
                PageReaders::AllowList(kept)
            }
        }
    }
}
fn load_and_parse(
    rel: &str,
    abs: &Path,
    src: &SourceNamespace,
    pol: &PolicyKey,
    opts: &IngestOptions,
    ts: TimestampUs,
) -> Result<(String, ParsedDocument), &'static str> {
    let mut oo = OpenOptions::new();
    oo.read(true);
    #[cfg(unix)]
    oo.custom_flags(
        (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK)
            .bits()
            .cast_signed(),
    );
    let f = oo.open(abs).map_err(|_| "io_read_failed")?;
    let meta = f.metadata().map_err(|_| "io_read_failed")?;
    if !meta.is_file() {
        return Err("io_read_failed");
    }
    if meta.len() > opts.max_file_bytes as u64 {
        return Err("exceeds max_file_bytes");
    }
    let mut buf = Vec::with_capacity((meta.len() as usize).min(opts.max_file_bytes));
    f.take(opts.max_file_bytes as u64 + 1)
        .read_to_end(&mut buf)
        .map_err(|_| "io_read_failed")?;
    if buf.len() > opts.max_file_bytes {
        return Err("exceeds max_file_bytes");
    }
    let u = String::from_utf8(buf).map_err(|_| "invalid_utf8")?;
    if let Some(raw_mem) = raw_member_seg(rel)
        && MemberId::new(&raw_mem).is_err()
    {
        return Err("invalid_member_slug");
    }
    let body = normalize_nfc(&u).into_owned();
    let p = parse_document(rel, &body, src, pol, opts.target_chunk_words, ts)
        .map_err(|_| "parse_failed")?;
    Ok((body, p))
}
fn yaml_scalar(s: &str) -> String {
    let t = s.trim();
    if let Some(q) = t.chars().next().filter(|&c| c == '"' || c == '\'') {
        let (mut out, mut esc, mut it) = (String::new(), false, t[1..].chars().peekable());
        while let Some(c) = it.next() {
            match (q, esc, c) {
                ('"', true, _) => {
                    out.push(c);
                    esc = false;
                }
                ('"', false, '\\') => esc = true,
                ('\'', _, '\'') if it.peek() == Some(&'\'') => {
                    out.push('\'');
                    it.next();
                }
                (_, _, ch) if ch == q => break,
                _ => out.push(c),
            }
        }
        return out.trim().to_owned();
    }
    let b = t.as_bytes();
    let end = (0..b.len())
        .find(|&i| b[i] == b'#' && (i == 0 || b[i - 1].is_ascii_whitespace()))
        .unwrap_or(b.len());
    t[..end].trim().to_owned()
}
fn parse_readers(raw: &[String], malformed: bool) -> PageReaders {
    if malformed || raw.is_empty() || raw.len() > 256 {
        return PageReaders::Nobody;
    }
    let mut out = Vec::with_capacity(raw.len());
    for entry in raw {
        let Some(p) = Principal::normalize(entry) else {
            return PageReaders::Nobody;
        };
        out.push(p);
    }
    out.sort();
    out.dedup();
    PageReaders::AllowList(out)
}
fn strip_yaml_comment(s: &str) -> &str {
    let b = s.as_bytes();
    let (mut in_s, mut in_d, mut esc) = (false, false, false);
    for (i, &ch) in b.iter().enumerate() {
        if esc {
            esc = false;
            continue;
        }
        match ch {
            b'\\' if in_d => esc = true,
            b'"' if !in_s => in_d = !in_d,
            b'\'' if !in_d => in_s = !in_s,
            b'#' if !in_s && !in_d && (i == 0 || b[i - 1].is_ascii_whitespace()) => {
                return s[..i].trim();
            }
            _ => {}
        }
    }
    s.trim()
}
fn split_frontmatter(body: &str) -> (Option<Frontmatter>, &str) {
    let body = body.strip_prefix('\u{feff}').unwrap_or(body);
    let mut it = body.split_inclusive('\n');
    let Some(first) = it.next() else {
        return (None, body);
    };
    let ftr = first.trim();
    if ftr.starts_with("---") && ftr != "---" && ftr[3..].starts_with([' ', '\t']) {
        let mut off = first.len();
        for line in it {
            off += line.len();
            if !line.starts_with([' ', '\t']) && matches!(line.trim(), "---" | "...") {
                break;
            }
        }
        return (
            Some(Frontmatter {
                is_private: true,
                readers: Some(PageReaders::Nobody),
                ..Default::default()
            }),
            &body[off..],
        );
    }
    if ftr != "---" {
        return (None, body);
    }
    let (mut off, mut fm, mut list, mut saw_key) =
        (first.len(), Frontmatter::default(), 0_u8, false);
    let (mut saw_r, mut bad_r, mut raw_r) = (false, false, Vec::new());
    for line in it {
        off += line.len();
        let tr = line.trim();
        let ind = line.starts_with([' ', '\t']);
        if !ind && (tr == "---" || tr == "...") {
            if saw_r {
                let parsed_r = parse_readers(&raw_r, bad_r);
                fm.readers = Some(match fm.readers.take() {
                    Some(prev) => intersect_readers(prev, parsed_r),
                    None => parsed_r,
                });
            }
            return (Some(fm), &body[off..]);
        }
        if tr.is_empty() || tr.starts_with('#') {
            continue;
        }
        if list != 0 {
            if let Some(item) = tr.strip_prefix("- ") {
                let c = yaml_scalar(item);
                if list == 1 && !c.is_empty() {
                    fm.aliases.push(c);
                } else if list == 2 {
                    raw_r.push(c);
                }
                continue;
            }
            if ind {
                bad_r |= list == 2;
                continue;
            }
            list = 0;
        }
        if ind {
            if !saw_key {
                fm.is_private = true;
                fm.readers = Some(PageReaders::Nobody);
            }
            continue;
        }
        if tr.starts_with(['{', '?', '&', '*', '!', ':']) {
            fm.is_private = true;
            fm.readers = Some(PageReaders::Nobody);
            continue;
        }
        let Some((rk, v)) = tr.split_once(':') else {
            fm.is_private = true;
            fm.readers = Some(PageReaders::Nobody);
            continue;
        };
        saw_key = true;
        let (key, val) = (yaml_scalar(rk).to_ascii_lowercase(), yaml_scalar(v));
        let v_clean = strip_yaml_comment(v.trim());
        let special = val.is_empty() || v_clean.starts_with(['|', '>', '&', '*', '!', '[', '{']);
        let low = val.to_ascii_lowercase();
        let nf = !matches!(low.as_str(), "false" | "no" | "0" | "off");
        let is_pub = !special && matches!(low.as_str(), "public" | "world");
        match key.as_str() {
            "<<" => {
                fm.is_private = true;
                fm.readers = Some(PageReaders::Nobody);
            }
            "title" if !val.is_empty() => fm.title = Some(val),
            "type" => {
                if special || matches!(low.as_str(), "atom" | "question" | "concept" | "event") {
                    fm.is_derived = true;
                    fm.derived_origin_restricted = true;
                    fm.is_private = true;
                    fm.owner_only |= special || low == "question";
                }
                if !val.is_empty() {
                    fm.page_type = Some(val);
                }
            }
            "private" => fm.is_private |= nf,
            "owner_only" => (fm.owner_only |= nf, fm.is_private |= nf).0,
            "visibility" if !is_pub => {
                fm.is_private = true;
                fm.owner_only |= special || matches!(low.as_str(), "owner" | "owner_only");
            }
            "access" | "confidentiality" | "privacy" if !is_pub => fm.is_private = true,
            "derived_from" => {
                fm.is_derived = true;
                fm.derived_origin_restricted = true;
                fm.is_private = true;
            }
            "pinned_question" => {
                fm.is_derived = true;
                fm.derived_origin_restricted = true;
                fm.is_private = true;
                fm.owner_only = true;
            }
            "readable-by" | "readableby" | "readable by" | "readers" => {
                saw_r = true;
                bad_r = true;
            }
            "readable_by" => {
                if saw_r {
                    bad_r = true;
                }
                saw_r = true;
                if val.is_empty() {
                    list = 2;
                } else if let Some(inner) =
                    v_clean.strip_prefix('[').and_then(|s| s.strip_suffix(']'))
                {
                    let inner = inner.trim();
                    if inner.is_empty() {
                        bad_r = true;
                    } else {
                        raw_r.extend(inner.split(',').map(yaml_scalar));
                    }
                } else {
                    raw_r.push(val);
                }
            }
            "aliases" if val.is_empty() => list = 1,
            "aliases" => fm.aliases.extend(
                val.trim_matches(['[', ']'])
                    .split(',')
                    .map(yaml_scalar)
                    .filter(|c| !c.is_empty()),
            ),
            _ => {}
        }
    }
    (
        Some(Frontmatter {
            is_private: true,
            readers: Some(PageReaders::Nobody),
            ..Default::default()
        }),
        body,
    )
}
fn first_heading(body: &str) -> Option<String> {
    let mut fence = None::<u8>;
    body.lines().map(str::trim).find_map(|tr| {
        (!step_fence(tr, &mut fence) && fence.is_none() && is_atx_heading(tr))
            .then(|| tr.trim_start_matches('#').trim())
            .filter(|t| !t.is_empty())
            .map(str::to_owned)
    })
}
fn step_fence(tr: &str, state: &mut Option<u8>) -> bool {
    let ch = if tr.starts_with("```") {
        b'`'
    } else if tr.starts_with("~~~") {
        b'~'
    } else {
        return false;
    };
    *state = if *state == Some(ch) {
        None
    } else {
        state.or(Some(ch))
    };
    true
}
fn is_atx_heading(tr: &str) -> bool {
    let h = tr.bytes().take_while(|&b| b == b'#').count();
    (1..=6).contains(&h)
        && tr
            .as_bytes()
            .get(h)
            .is_some_and(|&b| b == b' ' || b == b'\t')
}
fn raw_member_seg(raw: &str) -> Option<String> {
    let norm = raw.replace('\\', "/").to_ascii_lowercase();
    let base = norm
        .strip_suffix(".md")
        .or_else(|| norm.strip_suffix(".markdown"))
        .unwrap_or(&norm);
    base.strip_prefix(MEMBER_PAGE_PREFIX)
        .map(|rest| rest.split('/').next().unwrap_or(rest).to_owned())
}
fn strip_md_ext(raw: &str) -> String {
    let low = raw.replace('\\', "/").to_ascii_lowercase();
    let base = low
        .strip_suffix(".md")
        .or_else(|| low.strip_suffix(".markdown"))
        .unwrap_or(&low);
    let ok = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | '.' | '-');
    let segs: Vec<String> = base
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| {
            let folded = s
                .chars()
                .map(|c| if ok(c) { c } else { '-' })
                .collect::<String>()
                .trim_matches(['-', '.'])
                .to_owned();
            if folded.is_empty() {
                let dig = Sha256::digest(s.as_bytes());
                let mut h = String::from("u-");
                for b in &dig[..6] {
                    use std::fmt::Write as _;
                    let _ = write!(&mut h, "{b:02x}");
                }
                h
            } else {
                folded
            }
        })
        .collect();
    segs.join("/")
}
fn collect_files_sorted(
    root: &Path,
    dir: &Path,
    exts: &HashSet<String>,
    out: &mut Vec<(String, PathBuf)>,
) -> Res<()> {
    let mut entries: Vec<_> = fs::read_dir(dir)?.collect::<Result<_, _>>()?;
    entries.sort_by_key(fs::DirEntry::file_name);
    for e in entries {
        let n = e.file_name().to_string_lossy().into_owned();
        if n.starts_with('.') || matches!(n.as_str(), "node_modules" | "target" | ".git") {
            continue;
        }
        let p = e.path();
        let meta = fs::symlink_metadata(&p)?;
        if meta.is_dir() {
            collect_files_sorted(root, &p, exts, out)?;
        } else if meta.is_file()
            && p.extension()
                .and_then(|x| x.to_str())
                .is_some_and(|x| exts.contains(&x.to_ascii_lowercase()))
        {
            let rel = p
                .strip_prefix(root)
                .unwrap_or(&p)
                .to_string_lossy()
                .replace('\\', "/");
            out.push((rel, p));
        }
    }
    Ok(())
}
