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
    AccessScope, AclRef, ChunkId, HandleTrustCeiling, LocalAuthority, MAX_SAFE_INT,
    MEMBER_PAGE_PREFIX, MIN_SAFE_I64, MemberId, PageId, PageReaders, PageSlug, PolicyCaps,
    Principal, RequestId, SafeText, SourceNamespace, TimestampUs, normalize_alias,
    parse_withdrawn_tag,
};
use gbrain_next_storage::{
    BatchReceipt, BatchReceiptStatus, ChunkWriteInput, ExtractionLedgerRow, ExtractionStatus,
    FactBlockKind, FactWithdrawalInput, LinkRow, LinkWriteInput, MAX_BATCH_BYTES, MAX_BATCH_OPS,
    MAX_DECODE_BLOB_BYTES, MAX_DECODE_STRING_BYTES, MAX_DECODE_VEC_ITEMS, MAX_SECTIONS_PER_PAGE,
    OpenMode, PageMetaRow, PageWriteInput, PolicyKey, SectionSpan, SourceManifestRow, StorageError,
    WriteBatch, WriteOp, fact_fingerprint_v1_hex, fact_fingerprint_v2_hex,
    legacy_withdrawn_prefix_16, normalize_sections,
};
use unicode_normalization::UnicodeNormalization;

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

/// One file that failed extraction during directory ingestion.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct FailedIngestFile {
    /// Relative path inside the source directory.
    pub path: String,
    /// Short machine-readable failure reason (e.g. `non_utf8`, `duplicate_slug`, `exceeds_batch_bytes`).
    pub reason: String,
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
    /// Relative paths and reasons for files that failed extraction (for partial-import diagnostics).
    pub failed_files: Vec<FailedIngestFile>,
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

fn check_and_size_page(
    body: &str,
    p: &ParsedDocument,
    src: &SourceNamespace,
    ts: TimestampUs,
) -> Option<usize> {
    let (sl, tl, pt) = (
        p.slug.as_str().len(),
        p.title.as_str().len(),
        p.page_type.as_str().len(),
    );
    if body.len() > MAX_DECODE_BLOB_BYTES
        || sl > MAX_DECODE_STRING_BYTES
        || tl > MAX_DECODE_STRING_BYTES
        || pt > MAX_DECODE_STRING_BYTES
        || p.sections.len() > MAX_SECTIONS_PER_PAGE
        || p.chunks.len() > MAX_DECODE_VEC_ITEMS
        || p.aliases.len() > MAX_DECODE_VEC_ITEMS
        || p.links.len() > MAX_DECODE_VEC_ITEMS
    {
        return None;
    }
    let member_owner_id = p
        .slug
        .as_str()
        .strip_prefix(MEMBER_PAGE_PREFIX)
        .and_then(|rest| rest.split('/').next())
        .and_then(|id| MemberId::new(id).ok());
    let mo = member_owner_id.as_ref().map_or(0, |m| m.as_str().len());
    let meta_raw = src
        .as_str()
        .len()
        .saturating_add(sl)
        .saturating_add(tl)
        .saturating_add(pt)
        .saturating_add(mo);
    if meta_raw > MAX_DECODE_STRING_BYTES {
        return None;
    }
    let sum_ps = |ps: &[Principal]| {
        ps.iter()
            .fold(0_usize, |a, r| a.saturating_add(r.as_str().len() + 4))
    };
    let rules_n = p
        .policy
        .folder_rule_ids
        .iter()
        .fold(0_usize, |a, r| a.saturating_add(r.as_str().len() + 4));
    let readers_n = match &p.policy.page_readers {
        PageReaders::AllowList(ps) => sum_ps(ps),
        _ => 0,
    };
    let pol_raw = p
        .policy
        .source_id
        .as_str()
        .len()
        .saturating_add(rules_n)
        .saturating_add(readers_n)
        .saturating_add(sum_ps(&p.policy.derived_origin_labelled_for));
    let pol_enc = p.policy.encode().len();
    if pol_raw > MAX_DECODE_STRING_BYTES || pol_enc > MAX_DECODE_STRING_BYTES {
        return None;
    }
    let meta_enc = PageMetaRow {
        dense_slot: u32::MAX,
        page_id: PageId::new(MAX_SAFE_INT).ok()?,
        source_id: src.clone(),
        slug: p.slug.clone(),
        title: p.title.clone(),
        member_owner_id,
        page_type: p.page_type.clone(),
        acl_ref: AclRef(u32::MAX),
        effective_date_us: ts,
        deleted_at_us: Some(TimestampUs::new(MIN_SAFE_I64).ok()?),
        revision: u64::MAX,
        body_len: body.len() as u32,
        chunk_count: p.chunks.len() as u32,
    }
    .encode()
    .len();
    if meta_enc > MAX_DECODE_STRING_BYTES {
        return None;
    }
    let (mut norm_seen, mut norms, mut raw_ab) = (
        HashSet::with_capacity(p.aliases.len()),
        Vec::with_capacity(p.aliases.len()),
        0_usize,
    );
    for a in &p.aliases {
        if a.as_str().len() > MAX_DECODE_STRING_BYTES {
            return None;
        }
        raw_ab = raw_ab.saturating_add(a.as_str().len().saturating_add(8));
        let norm = normalize_alias(a.as_str());
        if norm.is_empty() {
            return None;
        }
        if norm_seen.insert(norm.clone()) {
            norms.push(norm);
        }
    }
    let norm_bytes = serde_json::to_vec(&norms).ok()?.len();
    if norm_bytes > MAX_DECODE_BLOB_BYTES {
        return None;
    }
    let (mut link_raw_bytes, mut link_enc_bytes) = (0_usize, 0_usize);
    for l in &p.links {
        let rlb = l
            .link_type
            .as_str()
            .len()
            .saturating_add(l.to_source.as_str().len())
            .saturating_add(l.to_slug.as_str().len())
            .saturating_add(32);
        if rlb > MAX_DECODE_STRING_BYTES {
            return None;
        }
        let elb = LinkRow {
            from_slot: u32::MAX,
            link_type: l.link_type.clone(),
            to_source: l.to_source.clone(),
            to_slug: l.to_slug.clone(),
            created_at_us: l.created_at_us,
        }
        .encode()
        .len();
        if elb > MAX_DECODE_STRING_BYTES {
            return None;
        }
        link_raw_bytes = link_raw_bytes.saturating_add(rlb);
        link_enc_bytes = link_enc_bytes.saturating_add(elb);
    }
    let chunk_b = p.chunks.len().saturating_mul(24);
    let sec_b = p.sections.len().saturating_mul(32);
    let raw_total = 64_usize
        .saturating_add(pol_raw)
        .saturating_add(body.len())
        .saturating_add(meta_raw)
        .saturating_add(chunk_b)
        .saturating_add(sec_b)
        .saturating_add(raw_ab)
        .saturating_add(link_raw_bytes);
    let val_total = 64_usize
        .saturating_add(meta_enc)
        .saturating_add(pol_enc)
        .saturating_add(body.len())
        .saturating_add(link_enc_bytes)
        .saturating_add(norm_bytes.max(raw_ab))
        .saturating_add(chunk_b);
    Some(raw_total.max(val_total))
}

fn ledger_row_bytes(src: &SourceNamespace, rel: &str, ts: TimestampUs) -> Option<usize> {
    const WORST_DETAIL: &str = "exceeds max_file_bytes";
    let (src_len, doc_len, det_len) = (src.as_str().len(), rel.len(), WORST_DETAIL.len());
    let row_raw = src_len.saturating_add(doc_len).saturating_add(det_len);
    if doc_len > MAX_DECODE_STRING_BYTES || row_raw > MAX_DECODE_STRING_BYTES {
        return None;
    }
    let row_enc = ExtractionLedgerRow {
        source_id: src.clone(),
        doc_id: SafeText::new(rel).ok()?,
        status: ExtractionStatus::Failed,
        updated_at_us: ts,
        detail: Some(SafeText::new(WORST_DETAIL).ok()?),
    }
    .encode()
    .len();
    (row_enc <= MAX_DECODE_STRING_BYTES).then_some(64_usize.saturating_add(row_raw.max(row_enc)))
}

/// Walks `root_dir` in deterministic UTF-8 byte order (`W32`), parses Markdown/code files
/// into `H4` sections, chunks, wiki links, and `## Facts` rows, enforces `B-privacy`
/// (`FACT_WITHDRAWALS`/`FACT_PURGES`), commits `W34` receipts through `index`, and triggers
/// `maybe_compact` after every batch to keep peak RAM bounded on large corpora.
pub fn ingest_markdown_dir(
    index: &LexicalIndex,
    root_dir: impl AsRef<Path>,
    opts: &IngestOptions,
) -> Res<IngestReport> {
    ingest_markdown_dir_with_batch_hook(index, root_dir, opts, |np, nc| {
        if let Err(e @ IndexError::Storage(StorageError::KernelPoisoned { .. })) =
            index.maybe_compact()
        {
            return Err(e);
        }
        Ok((np, nc))
    })
}

/// Walks `root_dir` in deterministic UTF-8 byte order (`W32`) using `commit_persisted`
/// WITHOUT running `maybe_compact` between batches.
pub fn ingest_markdown_dir_persisted(
    index: &LexicalIndex,
    root_dir: impl AsRef<Path>,
    opts: &IngestOptions,
) -> Res<IngestReport> {
    ingest_markdown_dir_with_batch_hook(index, root_dir, opts, |np, nc| Ok((np, nc)))
}

/// Walks `root_dir` committing one batch at a time and invoking `on_batch(next_page_id, next_chunk_id)`
/// after every committed batch so callers holding an outer write lock can advance watermarks, drop the
/// lock, run `maybe_compact()` off-lock (keeping peak RAM flat on large imports), and re-acquire it.
pub fn ingest_markdown_dir_with_batch_hook<F>(
    index: &LexicalIndex,
    root_dir: impl AsRef<Path>,
    opts: &IngestOptions,
    mut on_batch: F,
) -> Res<IngestReport>
where
    F: FnMut(u64, u64) -> Res<(u64, u64)>,
{
    let root = root_dir.as_ref();
    if !root.is_dir() {
        return Err(IndexError::invalid_argument(
            "root_dir",
            format!("not a dir: {}", root.display()),
        ));
    }
    let health = index.storage().health()?;
    if health.mode == OpenMode::ReadOnly {
        return Err(IndexError::Storage(StorageError::ReadOnly {
            message: "cannot ingest into ReadOnly LexicalIndex".into(),
        }));
    }
    if health.poisoned {
        return Err(IndexError::Storage(StorageError::KernelPoisoned {
            correlation_id: "ingest_preflight".into(),
            trace_path: None,
            message: "cannot ingest into poisoned Storage handle".into(),
        }));
    }
    if opts.run_id.as_str().len() > MAX_DECODE_STRING_BYTES {
        return Err(IndexError::invalid_argument("run_id", "exceeds row cap"));
    }
    let now = || {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(1, |d| d.as_micros() as i64)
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
    let _ingest_guard = index.lock_ingest();
    let state = index.inspect_ingest_state(&src, opts.run_id.as_str())?;
    let (committed_batches, existing_chunks) = (state.committed_batches, state.existing_chunks);
    let local_all_scope = AccessScope::trusted_local(
        &LocalAuthority::from_ceiling(HandleTrustCeiling::LocalFull).expect("LocalFull"),
        false,
        true,
        None,
        PolicyCaps::all_supported(),
    );
    let ts = match opts.timestamp_us {
        Some(t) => t,
        None => match committed_batches.values().copied().min() {
            Some(prev_ts) => prev_ts,
            None => TimestampUs::new(now())?,
        },
    };
    for (rel, _) in &files {
        let _ = SafeText::new(rel)?;
        if ledger_row_bytes(&src, rel, ts).is_none() {
            return Err(IndexError::invalid_argument(
                "doc_id",
                "path exceeds row cap",
            ));
        }
    }
    let base_pol = opts
        .default_policy
        .clone()
        .unwrap_or_else(|| PolicyKey::public_world(src.clone()));
    let max_req = RequestId::new(format!(
        "ingest:{}:{}:{}",
        src.as_str(),
        opts.run_id.as_str(),
        files.len()
    ))?;
    let manifest_enc = SourceManifestRow {
        source_id: src.clone(),
        expected_docs,
        updated_at_us: ts,
    }
    .encode()
    .len();
    let receipt_enc = BatchReceipt {
        source_id: src.clone(),
        run_id: opts.run_id.clone(),
        batch_index: u32::MAX,
        expected_batches: u32::MAX,
        item_count: u32::MAX,
        status: BatchReceiptStatus::Committed,
        recorded_at_us: ts,
    }
    .encode()
    .len();
    if receipt_enc > MAX_DECODE_STRING_BYTES {
        return Err(IndexError::invalid_argument("run_id", "exceeds row cap"));
    }
    let overhead = max_req
        .as_str()
        .len()
        .saturating_add(48_usize.saturating_add(manifest_enc.max(src.as_str().len())))
        .saturating_add(
            64_usize.saturating_add(
                receipt_enc.max(
                    opts.run_id
                        .as_str()
                        .len()
                        .saturating_add(src.as_str().len()),
                ),
            ),
        )
        .saturating_add(512);
    let hard_max_b = MAX_BATCH_BYTES.saturating_sub(overhead);
    let pack_b = ((MAX_BATCH_BYTES * 3) / 4).min(hard_max_b);
    // Reserve 2 baseline slots (UpdateSourceManifest on batch 0 + RecordBatchReceipt); add +1 only when a batch emits RecordFactWithdrawals.
    let max_ops = MAX_BATCH_OPS - 2;
    let (mut next_p, mut next_c) = (
        opts.starting_page_id.max(state.top_page + 1),
        opts.starting_chunk_id.max(state.top_chunk + 1).max(1),
    );

    // Pass 1 (O(1) body RAM): size each file and drop parsed bodies immediately to plan batch ranges.
    let mut batches: Vec<std::ops::Range<usize>> = Vec::new();
    {
        let mut plan_seen: HashSet<String> = HashSet::new();
        let (mut b_start, mut cur_ops, mut cur_b, mut cur_has_w) =
            (0_usize, 0_usize, 0_usize, false);
        for (i, (rel, abs)) in files.iter().enumerate() {
            let led_b = ledger_row_bytes(&src, rel, ts).unwrap_or(512);
            let (item_ops, item_b, item_has_w) =
                match load_and_parse(rel, abs, &src, &base_pol, opts, ts) {
                    Ok((mut body, mut p)) if plan_seen.insert(p.slug.as_str().to_owned()) => {
                        let has_legacy_forgotten = p.prose_facts.iter().any(|f| {
                            !f.active
                                && f.forgotten
                                && !f.claim.trim().is_empty()
                                && parse_withdrawn_tag(&f.claim).is_none()
                        });
                        if has_legacy_forgotten {
                            let (redacted_body, n_redacted) = redact_legacy_forgotten_rows(&body);
                            if n_redacted > 0 {
                                body = redacted_body;
                                if let Ok(rp) = parse_document(
                                    rel,
                                    &body,
                                    &src,
                                    &base_pol,
                                    opts.target_chunk_words,
                                    ts,
                                ) {
                                    p = rp;
                                }
                            }
                        }
                        let struck_n = p
                            .prose_facts
                            .iter()
                            .filter(|f| {
                                !f.active
                                    && (f.forgotten || parse_withdrawn_tag(&f.claim).is_some())
                                    && !f.claim.trim().is_empty()
                            })
                            .count();
                        let w_est = estimate_withdrawals_batch_bytes(&src, &p.slug, struck_n);
                        match check_and_size_page(&body, &p, &src, ts) {
                            Some(pb)
                                if pb.saturating_add(w_est).saturating_add(led_b) <= hard_max_b =>
                            {
                                (
                                    2_usize,
                                    pb.saturating_add(w_est).saturating_add(led_b),
                                    struck_n > 0,
                                )
                            }
                            _ => (1_usize, led_b, false),
                        }
                    }
                    _ => (1_usize, led_b, false),
                };
            let head_extra = usize::from(batches.is_empty());
            let w_extra = usize::from(cur_has_w || item_has_w);
            if cur_ops > 0
                && (cur_ops + item_ops + head_extra + w_extra > max_ops
                    || cur_b.saturating_add(item_b) > pack_b)
            {
                batches.push(b_start..i);
                b_start = i;
                (cur_ops, cur_b, cur_has_w) = (0, 0, false);
            }
            cur_ops += item_ops;
            cur_b = cur_b.saturating_add(item_b);
            cur_has_w |= item_has_w;
        }
        if b_start < files.len() || batches.is_empty() {
            batches.push(b_start..files.len());
        }
    }

    // Pass 2 (O(MAX_BATCH_BYTES) RAM): read, parse, commit, and immediately drop one batch at a time.
    let (mut seen, expected_batches) = (HashSet::new(), batches.len() as u32);
    let (mut extracted_docs, mut failed_docs, mut total_chunks, mut total_links) = (0, 0, 0, 0);
    let (mut final_epoch, mut prose_facts, mut failed_files) =
        (index.epoch(), Vec::new(), Vec::new());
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
    for (bi, range) in batches.into_iter().enumerate() {
        let batch_slice = &files[range];
        let is_committed_batch = committed_batches.contains_key(&(bi as u32));
        let head_extra = usize::from(bi == 0);
        let max_batch_ops_here = max_ops.saturating_sub(head_extra);
        let led_costs: Vec<usize> = batch_slice
            .iter()
            .map(|(rel, _)| ledger_row_bytes(&src, rel, ts).unwrap_or(512))
            .collect();
        let mut rem_led: usize = led_costs.iter().copied().sum();
        let mut batch_ops = Vec::with_capacity(batch_slice.len().saturating_mul(2) + 3);
        let mut batch_withdrawals: Vec<FactWithdrawalInput> = Vec::new();
        let mut batch_bytes = 0_usize;
        if bi == 0 {
            batch_ops.push(WriteOp::UpdateSourceManifest(SourceManifestRow {
                source_id: src.clone(),
                expected_docs,
                updated_at_us: ts,
            }));
        }
        for (k, (rel, abs)) in batch_slice.iter().enumerate() {
            let led_b = led_costs[k];
            rem_led = rem_led.saturating_sub(led_b);
            let rem_items = batch_slice.len() - 1 - k;
            let doc_id = SafeText::new(rel)?;
            match load_and_parse(rel, abs, &src, &base_pol, opts, ts) {
                Ok((mut body, mut p)) if seen.insert(p.slug.as_str().to_owned()) => {
                    // B-privacy: extract withdrawals from struck/forgotten rows, fail closed on purged
                    // claims and non-forgotten plaintext resurrections, and deterministically redact
                    // legacy plaintext `forgotten:` rows to `~~[withdrawn:<16hex>]~~` so W34 batch
                    // replays and re-imports produce bit-identical, plaintext-free WriteBatches.
                    let mut doc_withdrawals: Vec<FactWithdrawalInput> = Vec::new();
                    let mut doc_struck_keys: HashSet<String> = HashSet::new();
                    for frow in &p.prose_facts {
                        if !frow.active
                            && (frow.forgotten || parse_withdrawn_tag(&frow.claim).is_some())
                            && let Some(w) =
                                ingest_withdrawal_from_struck(&src, &p.slug, &frow.claim, ts)
                        {
                            if let Some(ref v2) = w.fp_v2 {
                                doc_struck_keys.insert(format!("v2:{v2}"));
                            }
                            if let Some(ref v1) = w.fp_v1 {
                                doc_struck_keys.insert(format!("v1:{v1}"));
                            }
                            if let Some(ref l16) = w.legacy_prefix_16 {
                                doc_struck_keys.insert(format!("l16:{l16}"));
                            }
                            doc_withdrawals.push(w);
                        }
                    }
                    let mut blocked_reason: Option<&'static str> = None;
                    for frow in &p.prose_facts {
                        let has_plaintext =
                            frow.active || parse_withdrawn_tag(&frow.claim).is_none();
                        if !has_plaintext {
                            continue;
                        }
                        let is_legacy_forgotten = !frow.active && frow.forgotten;
                        if let Some(hit) =
                            index
                                .storage()
                                .check_fact_blocked(&src, &p.slug, &frow.claim)?
                        {
                            match hit.kind {
                                FactBlockKind::Purged => {
                                    blocked_reason = Some("fact_purged");
                                    break;
                                }
                                FactBlockKind::Withdrawn if !is_legacy_forgotten => {
                                    blocked_reason = Some("fact_withdrawn");
                                    break;
                                }
                                FactBlockKind::Withdrawn => {}
                            }
                        }
                        if !is_legacy_forgotten && !doc_struck_keys.is_empty() {
                            let claim_v2 = fact_fingerprint_v2_hex(&frow.claim);
                            let v2 = format!("v2:{claim_v2}");
                            let v1 = format!("v1:{}", fact_fingerprint_v1_hex(&frow.claim));
                            let l16 = format!("l16:{}", legacy_withdrawn_prefix_16(&frow.claim));
                            let l16_v2 = format!("l16:{}", &claim_v2[..16]);
                            if doc_struck_keys.contains(&v2)
                                || doc_struck_keys.contains(&v1)
                                || doc_struck_keys.contains(&l16)
                                || doc_struck_keys.contains(&l16_v2)
                            {
                                blocked_reason = Some("fact_withdrawn");
                                break;
                            }
                        }
                    }
                    if let Some(reason) = blocked_reason {
                        failed_docs += 1;
                        failed_files.push(FailedIngestFile {
                            path: rel.clone(),
                            reason: reason.to_owned(),
                        });
                        batch_ops.push(mk_led(doc_id, ExtractionStatus::Failed, Some(reason))?);
                        batch_bytes = batch_bytes.saturating_add(led_b);
                        continue;
                    }
                    let has_legacy_forgotten = p.prose_facts.iter().any(|f| {
                        !f.active
                            && f.forgotten
                            && !f.claim.trim().is_empty()
                            && parse_withdrawn_tag(&f.claim).is_none()
                    });
                    if has_legacy_forgotten {
                        let (redacted_body, n_redacted) = redact_legacy_forgotten_rows(&body);
                        if n_redacted > 0 {
                            body = redacted_body;
                            p = parse_document(
                                rel,
                                &body,
                                &src,
                                &base_pol,
                                opts.target_chunk_words,
                                ts,
                            )?;
                        }
                    }
                    let w_bytes =
                        estimate_withdrawals_batch_bytes(&src, &p.slug, doc_withdrawals.len());
                    let fits = check_and_size_page(&body, &p, &src, ts).filter(|&pb| {
                        let used_ops = batch_ops.len().saturating_sub(head_extra);
                        let w_op_slot = usize::from(
                            !batch_withdrawals.is_empty() || !doc_withdrawals.is_empty(),
                        );
                        used_ops + 2 + rem_items + w_op_slot <= max_batch_ops_here
                            && batch_bytes
                                .saturating_add(pb)
                                .saturating_add(w_bytes)
                                .saturating_add(led_b)
                                .saturating_add(rem_led)
                                <= hard_max_b
                    });
                    if let Some(pb) = fits {
                        // Resolve live slug ownership directly from storage so concurrent writes between batches never conflict on stale PageIds.
                        let page_id = match index.storage().get_page_meta_by_slug(
                            &src,
                            &p.slug,
                            &local_all_scope,
                        ) {
                            Ok(m) => m.page_id,
                            Err(StorageError::NotFound) => {
                                let id = PageId::new(next_p)?;
                                next_p += 1;
                                id
                            }
                            Err(e) => return Err(e.into()),
                        };
                        let reuse_cids = is_committed_batch
                            .then(|| existing_chunks.get(&page_id))
                            .flatten()
                            .filter(|cids| cids.len() == p.chunks.len());
                        let mut chunks = Vec::with_capacity(p.chunks.len());
                        for (ci, (section_id, byte_start, byte_end, doc_len)) in
                            p.chunks.into_iter().enumerate()
                        {
                            let raw_cid = if let Some(cids) = reuse_cids {
                                cids[ci]
                            } else {
                                let c = next_c;
                                next_c += 1;
                                c
                            };
                            chunks.push(ChunkWriteInput {
                                chunk_id: ChunkId::new(raw_cid)?,
                                section_id,
                                byte_start,
                                byte_end,
                                doc_len,
                            });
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
                        batch_ops.push(WriteOp::UpsertPage(Box::new(PageWriteInput {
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
                        })));
                        batch_ops.push(mk_led(doc_id, ExtractionStatus::Extracted, None)?);
                        batch_withdrawals.extend(doc_withdrawals);
                        batch_bytes = batch_bytes
                            .saturating_add(pb)
                            .saturating_add(w_bytes)
                            .saturating_add(led_b);
                    } else {
                        failed_docs += 1;
                        failed_files.push(FailedIngestFile {
                            path: rel.clone(),
                            reason: "exceeds_batch_bytes".into(),
                        });
                        batch_ops.push(mk_led(
                            doc_id,
                            ExtractionStatus::Failed,
                            Some("exceeds_batch_bytes"),
                        )?);
                        batch_bytes = batch_bytes.saturating_add(led_b);
                    }
                }
                Ok(_) => {
                    failed_docs += 1;
                    failed_files.push(FailedIngestFile {
                        path: rel.clone(),
                        reason: "duplicate_slug".into(),
                    });
                    batch_ops.push(mk_led(
                        doc_id,
                        ExtractionStatus::Failed,
                        Some("duplicate_slug"),
                    )?);
                    batch_bytes = batch_bytes.saturating_add(led_b);
                }
                Err(why) => {
                    failed_docs += 1;
                    failed_files.push(FailedIngestFile {
                        path: rel.clone(),
                        reason: why.to_owned(),
                    });
                    batch_ops.push(mk_led(doc_id, ExtractionStatus::Failed, Some(why))?);
                    batch_bytes = batch_bytes.saturating_add(led_b);
                }
            }
        }
        if !batch_withdrawals.is_empty() {
            batch_ops.push(WriteOp::RecordFactWithdrawals(batch_withdrawals));
        }
        batch_ops.push(WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: src.clone(),
            run_id: opts.run_id.clone(),
            batch_index: bi as u32,
            expected_batches,
            item_count: batch_slice.len() as u32,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: ts,
        }));
        let request_id = RequestId::new(format!(
            "ingest:{}:{}:{bi}",
            src.as_str(),
            opts.run_id.as_str()
        ))?;
        let receipt = index.commit_persisted(&WriteBatch {
            request_id,
            ops: batch_ops,
        })?;
        final_epoch = receipt.epoch;
        if !receipt.replayed {
            index.record_allocated_ids(next_p.saturating_sub(1), next_c.saturating_sub(1));
        }
        let (refreshed_p, refreshed_c) = on_batch(next_p, next_c)?;
        next_p = next_p.max(refreshed_p);
        next_c = next_c.max(refreshed_c);
    }
    Ok(IngestReport {
        source_id: src,
        expected_docs,
        extracted_docs,
        failed_docs,
        failed_files,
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

/// Deterministically redacts legacy plaintext `~~claim~~ | ... | forgotten: ... |` rows inside
/// `<!-- gbrain:facts:begin --> ... <!-- gbrain:facts:end -->` (outside code fences) to hash-only
/// `~~[withdrawn:<v2[..16]>]~~` so zero forgotten plaintext lands in `PAGE_BODIES`, `CHUNKS`, or `LINKS`.
#[must_use]
pub fn redact_legacy_forgotten_rows(body: &str) -> (String, usize) {
    if !body.contains("gbrain:facts:begin") || !body.contains("~~") {
        return (body.to_owned(), 0);
    }
    let (mut fence, mut in_f, mut changed) = (None::<u8>, false, 0_usize);
    let mut out = String::with_capacity(body.len());
    for line in body.split_inclusive('\n') {
        let eol = if line.ends_with("\r\n") {
            "\r\n"
        } else if line.ends_with('\n') {
            "\n"
        } else {
            ""
        };
        let tr = line.trim();
        if !step_fence(tr, &mut fence) && fence.is_none() {
            if tr.ends_with("gbrain:facts:begin -->") {
                in_f = true;
                out.push_str(line);
                continue;
            }
            if tr.ends_with("gbrain:facts:end -->") {
                in_f = false;
                out.push_str(line);
                continue;
            }
            if in_f && tr.len() >= 2 && tr.starts_with('|') && tr.ends_with('|') {
                let mut cols: Vec<&str> = tr[1..tr.len() - 1].split('|').map(str::trim).collect();
                if cols.len() >= 10
                    && cols[0].parse::<u32>().is_ok()
                    && cols[9].starts_with("forgotten:")
                    && let Some(plain) = cols[1]
                        .strip_prefix("~~")
                        .and_then(|s| s.strip_suffix("~~"))
                        .map(str::trim)
                    && !plain.is_empty()
                    && parse_withdrawn_tag(plain).is_none()
                {
                    let h16 = &fact_fingerprint_v2_hex(plain)[..16];
                    let tag = format!("~~[withdrawn:{h16}]~~");
                    cols[1] = &tag;
                    out.push('|');
                    for col in &cols {
                        out.push(' ');
                        out.push_str(col);
                        out.push_str(" |");
                    }
                    out.push_str(eol);
                    changed += 1;
                    continue;
                }
            }
        }
        out.push_str(line);
    }
    (out, changed)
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
    let body = normalize_nfc(&u).into_owned();
    let p = parse_document(rel, &body, src, pol, opts.target_chunk_words, ts)
        .map_err(|_| "parse_failed")?;
    let raw_mem = raw_member_seg(rel);
    let slug_mem = p
        .slug
        .as_str()
        .strip_prefix(MEMBER_PAGE_PREFIX)
        .map(|rest| rest.split('/').next().unwrap_or(rest));
    if raw_mem.is_some() || slug_mem.is_some() {
        let valid = matches!(
            (raw_mem.as_deref(), slug_mem),
            (Some(raw_id), Some(slug_id)) if raw_id == slug_id && MemberId::new(slug_id).is_ok()
        );
        if !valid {
            return Err("invalid_member_slug");
        }
    }
    Ok((body, p))
}
fn has_bad_yaml_char(s: &str) -> bool {
    s.chars().any(|c| {
        matches!(
            c,
            '\0'..='\x08' | '\x0a'..='\x1f' | '\u{0085}' | '\u{2028}' | '\u{2029}'
        )
    })
}
fn strip_one_eol(line: &str) -> &str {
    let s = line.strip_suffix('\n').unwrap_or(line);
    s.strip_suffix('\r').unwrap_or(s)
}
fn trim_ascii_ws(s: &str) -> &str {
    s.trim_matches(|c| matches!(c, ' ' | '\t'))
}
fn parse_yaml_scalar(s: &str, trim_quoted: bool) -> Result<(String, bool), ()> {
    if has_bad_yaml_char(s) {
        return Err(());
    }
    let t = trim_ascii_ws(s);
    if let Some(rest_d) = t.strip_prefix('"') {
        let (mut out, mut esc, mut closed, mut tail) = (String::new(), false, false, "");
        for (idx, c) in rest_d.char_indices() {
            if esc {
                match c {
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    '/' => out.push('/'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    ' ' => out.push(' '),
                    _ => return Err(()),
                }
                esc = false;
            } else if c == '\\' {
                esc = true;
            } else if c == '"' {
                closed = true;
                tail = &rest_d[idx + 1..];
                break;
            } else {
                out.push(c);
            }
        }
        if !closed || esc {
            return Err(());
        }
        let rt = tail.trim_start_matches([' ', '\t']);
        if !(rt.is_empty() || tail.starts_with([' ', '\t']) && rt.starts_with('#')) {
            return Err(());
        }
        return Ok((
            if trim_quoted {
                trim_ascii_ws(&out).to_owned()
            } else {
                out
            },
            true,
        ));
    }
    if let Some(rest_s) = t.strip_prefix('\'') {
        let (mut out, mut closed, mut tail) = (String::new(), false, "");
        let mut it = rest_s.char_indices().peekable();
        while let Some((idx, c)) = it.next() {
            if c == '\'' {
                if it.peek().is_some_and(|&(_, nc)| nc == '\'') {
                    out.push('\'');
                    it.next();
                } else {
                    closed = true;
                    tail = &rest_s[idx + 1..];
                    break;
                }
            } else {
                out.push(c);
            }
        }
        if !closed {
            return Err(());
        }
        let rt = tail.trim_start_matches([' ', '\t']);
        if !(rt.is_empty() || tail.starts_with([' ', '\t']) && rt.starts_with('#')) {
            return Err(());
        }
        return Ok((
            if trim_quoted {
                trim_ascii_ws(&out).to_owned()
            } else {
                out
            },
            true,
        ));
    }
    let b = t.as_bytes();
    let end = (0..b.len())
        .find(|&i| b[i] == b'#' && (i == 0 || matches!(b[i - 1], b' ' | b'\t')))
        .unwrap_or(b.len());
    Ok((trim_ascii_ws(&t[..end]).to_owned(), false))
}
fn is_yaml_iso_date(val: &str) -> bool {
    let b = val.as_bytes();
    if b.len() < 8 || !b[0..4].iter().all(u8::is_ascii_digit) || b[4] != b'-' {
        return false;
    }
    let m_len = b[5..].iter().take_while(|c| c.is_ascii_digit()).count();
    if !(1..=2).contains(&m_len) || b.get(5 + m_len) != Some(&b'-') {
        return false;
    }
    let d_off = 6 + m_len;
    let d_len = b[d_off..].iter().take_while(|c| c.is_ascii_digit()).count();
    if !(1..=2).contains(&d_len) {
        return false;
    }
    let end = d_off + d_len;
    end == b.len() || matches!(b[end], b'T' | b't' | b' ')
}
fn is_yaml_unquoted_non_string(val: &str) -> bool {
    if val.is_empty() || val.starts_with(['[', '{', '!', '&', '*', '|', '>', '?', '%', '@', '\x60'])
    {
        return true;
    }
    let low = val.to_ascii_lowercase();
    if matches!(
        low.as_str(),
        "null"
            | "~"
            | "true"
            | "false"
            | "yes"
            | "no"
            | "on"
            | "off"
            | ".inf"
            | "+.inf"
            | "-.inf"
            | ".nan"
    ) {
        return true;
    }
    if low.starts_with("0x") || low.starts_with("0o") || low.starts_with("0b") {
        return true;
    }
    is_yaml_iso_date(val) || val.parse::<f64>().is_ok()
}
fn parse_reader_item(raw: &str) -> Option<String> {
    let (val, quoted) = parse_yaml_scalar(raw, false).ok()?;
    if !quoted && is_yaml_unquoted_non_string(&val) {
        return None;
    }
    Some(val)
}
fn split_yaml_flow_list(inner: &str) -> Option<Vec<&str>> {
    let (mut items, mut start, mut in_s, mut in_d, mut esc) =
        (Vec::new(), 0_usize, false, false, false);
    let b = inner.as_bytes();
    let mut i = 0_usize;
    while i < b.len() {
        let ch = b[i];
        if esc {
            esc = false;
            i += 1;
            continue;
        }
        match ch {
            b'\\' if in_d => esc = true,
            b'"' if in_d => in_d = false,
            b'"' if !in_s && trim_ascii_ws(&inner[start..i]).is_empty() => in_d = true,
            b'\'' if in_s => {
                if b.get(i + 1) == Some(&b'\'') {
                    i += 1;
                } else {
                    in_s = false;
                }
            }
            b'\'' if !in_d && trim_ascii_ws(&inner[start..i]).is_empty() => in_s = true,
            b'[' | b']' | b'{' | b'}' if !in_s && !in_d => return None,
            b',' if !in_s && !in_d => {
                let piece = trim_ascii_ws(&inner[start..i]);
                if piece.is_empty() {
                    return None;
                }
                items.push(piece);
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    if in_s || in_d || esc {
        return None;
    }
    let last = trim_ascii_ws(&inner[start..]);
    if last.is_empty() {
        return None;
    }
    items.push(last);
    Some(items)
}
fn split_yaml_kv(tr: &str) -> Option<(&str, &str)> {
    let b = tr.as_bytes();
    let (mut in_s, mut in_d, mut esc, mut i) = (false, false, false, 0_usize);
    while i < b.len() {
        let ch = b[i];
        if esc {
            esc = false;
            i += 1;
            continue;
        }
        match ch {
            b'\\' if in_d => esc = true,
            b'"' if !in_s => in_d = !in_d,
            b'\'' if !in_d => {
                if in_s && b.get(i + 1) == Some(&b'\'') {
                    i += 1;
                } else {
                    in_s = !in_s;
                }
            }
            b':' if !in_s && !in_d && b.get(i + 1).is_none_or(|&n| n == b' ' || n == b'\t') => {
                return Some((&tr[..i], &tr[i + 1..]));
            }
            _ => {}
        }
        i += 1;
    }
    None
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
    let (mut in_s, mut in_d, mut esc, mut at_start, mut i) = (false, false, false, true, 0_usize);
    while i < b.len() {
        let ch = b[i];
        if esc {
            esc = false;
            i += 1;
            continue;
        }
        match ch {
            b'\\' if in_d => esc = true,
            b'"' if in_d => in_d = false,
            b'"' if !in_s && at_start => {
                in_d = true;
                at_start = false;
            }
            b'\'' if in_s => {
                if b.get(i + 1) == Some(&b'\'') {
                    i += 1;
                } else {
                    in_s = false;
                }
            }
            b'\'' if !in_d && at_start => {
                in_s = true;
                at_start = false;
            }
            b'#' if !in_s && !in_d && (i == 0 || b[i - 1].is_ascii_whitespace()) => {
                return trim_ascii_ws(&s[..i]);
            }
            b'[' | b',' if !in_s && !in_d => at_start = true,
            b' ' | b'\t' if !in_s && !in_d => {}
            _ if !in_s && !in_d => at_start = false,
            _ => {}
        }
        i += 1;
    }
    trim_ascii_ws(s)
}
fn fail_closed_fm() -> Frontmatter {
    Frontmatter {
        is_private: true,
        readers: Some(PageReaders::Nobody),
        ..Default::default()
    }
}
fn split_frontmatter(body: &str) -> (Option<Frontmatter>, &str) {
    let body = body.strip_prefix('\u{feff}').unwrap_or(body);
    let mut it = body.split_inclusive('\n');
    let (mut off, mut saw_directive, mut saw_bad_leading) = (0_usize, false, false);
    let first = loop {
        let Some(line) = it.next() else {
            return if saw_directive {
                (Some(fail_closed_fm()), body)
            } else {
                (None, body)
            };
        };
        off += line.len();
        let raw_line = strip_one_eol(line);
        let u_tr = raw_line.trim();
        if u_tr.is_empty() {
            if has_bad_yaml_char(raw_line) || !trim_ascii_ws(raw_line).is_empty() {
                saw_bad_leading = true;
            }
            continue;
        }
        let is_dir = (u_tr.starts_with("%YAML")
            && u_tr
                .as_bytes()
                .get(5)
                .is_none_or(|&b| b == b' ' || b == b'\t' || b == b'\r'))
            || (u_tr.starts_with("%TAG")
                && u_tr
                    .as_bytes()
                    .get(4)
                    .is_none_or(|&b| b == b' ' || b == b'\t' || b == b'\r'));
        if is_dir {
            if saw_bad_leading
                || raw_line.starts_with(char::is_whitespace)
                || has_bad_yaml_char(raw_line)
            {
                return (Some(fail_closed_fm()), body);
            }
            saw_directive = true;
            continue;
        }
        break raw_line;
    };
    let ftr = trim_ascii_ws(first);
    if first.trim().starts_with("---") {
        if saw_bad_leading
            || first.starts_with([' ', '\t'])
            || !ftr.starts_with("---")
            || has_bad_yaml_char(first)
        {
            return (Some(fail_closed_fm()), body);
        }
    } else {
        return if saw_directive {
            (Some(fail_closed_fm()), body)
        } else {
            (None, body)
        };
    }
    let after = &ftr[3..];
    if after.starts_with('-') && !saw_directive {
        return (None, body);
    }
    let supported_opener =
        after.is_empty() || after.eq_ignore_ascii_case("yaml") || after.eq_ignore_ascii_case("yml");
    if !supported_opener {
        for line in it {
            off += line.len();
            let rl = strip_one_eol(line);
            if !rl.starts_with([' ', '\t'])
                && !has_bad_yaml_char(rl)
                && matches!(trim_ascii_ws(rl), "---" | "...")
            {
                break;
            }
        }
        return (Some(fail_closed_fm()), &body[off..]);
    }
    let (
        mut fm,
        mut list,
        mut list_indent,
        mut saw_key,
        mut last_sensitive,
        mut last_scalar_nonempty,
    ) = (
        Frontmatter::default(),
        0_u8,
        None::<usize>,
        false,
        false,
        false,
    );
    let (mut saw_r, mut bad_r, mut raw_r) = (false, false, Vec::new());
    let is_privacy_key = |k: &str| {
        matches!(
            k,
            "<<" | "type"
                | "private"
                | "owner_only"
                | "visibility"
                | "access"
                | "confidentiality"
                | "privacy"
                | "readable_by"
                | "readable-by"
                | "readableby"
                | "readable by"
                | "readers"
        )
    };
    let is_ind_priv_key =
        |k: &str| is_privacy_key(k) || matches!(k, "derived_from" | "pinned_question");
    for line in it {
        off += line.len();
        let raw_line = strip_one_eol(line);
        let tr = trim_ascii_ws(raw_line);
        let ind = raw_line.starts_with([' ', '\t']);
        let ind_has_tab = raw_line
            .bytes()
            .take_while(|&b| matches!(b, b' ' | b'\t'))
            .any(|b| b == b'\t');
        let bad_char = has_bad_yaml_char(raw_line)
            || raw_line
                .chars()
                .next()
                .is_some_and(|c| c.is_whitespace() && !matches!(c, ' ' | '\t'));
        if !ind && !bad_char && (tr == "---" || tr == "...") {
            if saw_r {
                let parsed_r = parse_readers(&raw_r, bad_r);
                if bad_r || matches!(parsed_r, PageReaders::Nobody) {
                    fm.is_private = true;
                }
                fm.readers = Some(match fm.readers.take() {
                    Some(prev) => intersect_readers(prev, parsed_r),
                    None => parsed_r,
                });
            }
            return (Some(fm), &body[off..]);
        }
        if bad_char {
            fm.is_private = true;
            fm.readers = Some(PageReaders::Nobody);
            bad_r = true;
            continue;
        }
        if tr.is_empty() || tr.starts_with('#') {
            continue;
        }
        if list != 0 {
            if let Some(item) = tr.strip_prefix("- ") {
                let sp = raw_line.bytes().take_while(|&b| b == b' ').count();
                let indent_ok = !ind_has_tab && *list_indent.get_or_insert(sp) == sp;
                if !indent_ok {
                    fm.is_private = true;
                    fm.readers = Some(PageReaders::Nobody);
                    bad_r |= list == 2;
                    continue;
                }
                if list == 1 {
                    match parse_yaml_scalar(item, true) {
                        Ok((c, _)) if !c.is_empty() => fm.aliases.push(c),
                        Ok(_) => {}
                        Err(()) => {
                            fm.is_private = true;
                            fm.readers = Some(PageReaders::Nobody);
                        }
                    }
                } else if list == 2 {
                    match parse_reader_item(item) {
                        Some(c) => raw_r.push(c),
                        None => bad_r = true,
                    }
                }
                continue;
            }
            if ind {
                if ind_has_tab || list != 3 {
                    fm.is_private = true;
                    fm.readers = Some(PageReaders::Nobody);
                    bad_r |= list == 2;
                } else if split_yaml_kv(tr).is_some_and(|(rk, _)| {
                    parse_yaml_scalar(rk, false)
                        .map_or(true, |(k, _)| is_ind_priv_key(&k.to_ascii_lowercase()))
                }) {
                    fm.is_private = true;
                    fm.readers = Some(PageReaders::Nobody);
                }
                continue;
            }
            list = 0;
            list_indent = None;
        }
        if ind {
            let ind_priv = split_yaml_kv(tr).is_some_and(|(rk, _)| {
                parse_yaml_scalar(rk, false)
                    .map_or(true, |(k, _)| is_ind_priv_key(&k.to_ascii_lowercase()))
            });
            if ind_has_tab || !saw_key || last_sensitive || last_scalar_nonempty || ind_priv {
                fm.is_private = true;
                fm.readers = Some(PageReaders::Nobody);
            }
            continue;
        }
        if !tr
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '"' | '\''))
        {
            fm.is_private = true;
            fm.readers = Some(PageReaders::Nobody);
            continue;
        }
        let Some((rk, v)) = split_yaml_kv(tr) else {
            fm.is_private = true;
            fm.readers = Some(PageReaders::Nobody);
            continue;
        };
        saw_key = true;
        let Ok((key_raw, _)) = parse_yaml_scalar(rk, false) else {
            fm.is_private = true;
            fm.readers = Some(PageReaders::Nobody);
            last_sensitive = true;
            last_scalar_nonempty = true;
            continue;
        };
        let key = key_raw.to_ascii_lowercase();
        let v_clean = strip_yaml_comment(trim_ascii_ws(v));
        last_sensitive = is_privacy_key(&key);
        last_scalar_nonempty = !v_clean.is_empty();
        if key == "readable_by" {
            if saw_r {
                bad_r = true;
            }
            saw_r = true;
            if v_clean.is_empty() {
                list = 2;
                list_indent = None;
            } else if let Some(inner) = v_clean.strip_prefix('[').and_then(|s| s.strip_suffix(']'))
            {
                match split_yaml_flow_list(trim_ascii_ws(inner)) {
                    Some(items) => {
                        for item in items {
                            match parse_reader_item(item) {
                                Some(c) => raw_r.push(c),
                                None => bad_r = true,
                            }
                        }
                    }
                    None => bad_r = true,
                }
            } else {
                match parse_reader_item(v) {
                    Some(c) => raw_r.push(c),
                    None => bad_r = true,
                }
            }
            continue;
        }
        if key == "aliases" {
            if v_clean.is_empty() {
                list = 1;
                list_indent = None;
            } else if let Some(inner) = v_clean.strip_prefix('[').and_then(|s| s.strip_suffix(']'))
            {
                let inner_t = trim_ascii_ws(inner);
                if !inner_t.is_empty() {
                    if let Some(items) = split_yaml_flow_list(inner_t) {
                        for item in items {
                            match parse_yaml_scalar(item, true) {
                                Ok((c, _)) if !c.is_empty() => fm.aliases.push(c),
                                Ok(_) => {}
                                Err(()) => {
                                    fm.is_private = true;
                                    fm.readers = Some(PageReaders::Nobody);
                                }
                            }
                        }
                    } else {
                        fm.is_private = true;
                        fm.readers = Some(PageReaders::Nobody);
                    }
                }
            } else {
                match parse_yaml_scalar(v, true) {
                    Ok((c, _)) if !c.is_empty() => fm.aliases.push(c),
                    Ok(_) => {}
                    Err(()) => {
                        fm.is_private = true;
                        fm.readers = Some(PageReaders::Nobody);
                    }
                }
            }
            continue;
        }
        let Ok((val, v_quoted)) = parse_yaml_scalar(v, false) else {
            fm.is_private = true;
            fm.readers = Some(PageReaders::Nobody);
            continue;
        };
        let special = val.is_empty() || v_clean.starts_with(['|', '>', '&', '*', '!', '[', '{']);
        let low = val.to_ascii_lowercase();
        let nf = v_quoted || !matches!(low.as_str(), "false" | "no" | "0" | "off");
        let is_pub = !special && matches!(low.as_str(), "public" | "world");
        match key.as_str() {
            "<<" => {
                fm.is_private = true;
                fm.readers = Some(PageReaders::Nobody);
            }
            "title" => {
                let t = trim_ascii_ws(&val);
                if !t.is_empty() {
                    fm.title = Some(t.to_owned());
                }
            }
            "type" => {
                let t_low = val.trim().to_ascii_lowercase();
                if special
                    || t_low.is_empty()
                    || matches!(t_low.as_str(), "atom" | "question" | "concept" | "event")
                {
                    fm.is_derived = true;
                    fm.derived_origin_restricted = true;
                    fm.is_private = true;
                    fm.owner_only |= special || t_low.is_empty() || t_low == "question";
                }
                let t = trim_ascii_ws(&val);
                if !t.is_empty() {
                    fm.page_type = Some(t.to_owned());
                }
            }
            "private" => fm.is_private |= nf,
            "owner_only" => (fm.owner_only |= nf, fm.is_private |= nf).0,
            "visibility" if !is_pub => {
                fm.is_private = true;
                let v_low = val.trim().to_ascii_lowercase();
                fm.owner_only |=
                    special || v_low.is_empty() || matches!(v_low.as_str(), "owner" | "owner_only");
            }
            "access" | "confidentiality" | "privacy" if !is_pub => fm.is_private = true,
            "derived_from" => {
                fm.is_derived = true;
                fm.derived_origin_restricted = true;
                fm.is_private = true;
                if v_clean.is_empty() {
                    list = 3;
                    list_indent = None;
                }
            }
            "pinned_question" => {
                fm.is_derived = true;
                fm.derived_origin_restricted = true;
                fm.is_private = true;
                fm.owner_only = true;
                if v_clean.is_empty() {
                    list = 3;
                    list_indent = None;
                }
            }
            "readable-by" | "readableby" | "readable by" | "readers" => {
                saw_r = true;
                bad_r = true;
            }
            _ => {}
        }
    }
    (Some(fail_closed_fm()), body)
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
fn strip_suffix_ci<'a>(s: &'a str, suffix: &str) -> Option<&'a str> {
    let n = s.len().checked_sub(suffix.len())?;
    (s.is_char_boundary(n) && s[n..].eq_ignore_ascii_case(suffix)).then_some(&s[..n])
}
fn raw_member_seg(raw: &str) -> Option<String> {
    let norm = normalize_nfc(&raw.replace('\\', "/")).to_lowercase();
    let base = strip_suffix_ci(&norm, ".md")
        .or_else(|| strip_suffix_ci(&norm, ".markdown"))
        .unwrap_or(&norm);
    base.strip_prefix(MEMBER_PAGE_PREFIX)
        .map(|rest| rest.split('/').next().unwrap_or(rest).to_owned())
}
fn is_script_mark(c: char) -> bool {
    matches!(
        c,
        '\u{064B}'..='\u{0670}'
            | '\u{0900}'..='\u{0DFF}'
            | '\u{0E31}'..='\u{0E4E}'
            | '\u{0EB1}'..='\u{0ECD}'
            | '\u{0F71}'..='\u{0F84}'
            | '\u{102B}'..='\u{103E}'
            | '\u{17B4}'..='\u{17D3}'
    )
}
fn slugify_segment(s: &str) -> String {
    let nfc_raw = normalize_nfc(s);
    let cleaned: String = nfc_raw
        .nfd()
        .filter(|&c| {
            !('\u{0300}'..='\u{036f}').contains(&c) && !('\u{0591}'..='\u{05c7}').contains(&c)
        })
        .nfc()
        .filter(|&c| {
            !('\u{fe00}'..='\u{fe0f}').contains(&c) && !('\u{e0100}'..='\u{e01ef}').contains(&c)
        })
        .collect();
    let mut out = String::with_capacity(cleaned.len());
    let mut prev_dash = false;
    for ch in cleaned.to_lowercase().chars() {
        if (ch.is_alphanumeric() && !ch.is_uppercase())
            || matches!(ch, '_' | '.')
            || is_script_mark(ch)
        {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches(['-', '.']);
    if trimmed.is_empty() {
        let dig = Sha256::digest(nfc_raw.as_bytes());
        let mut h = String::from("u-");
        for b in &dig[..6] {
            use std::fmt::Write as _;
            let _ = write!(&mut h, "{b:02x}");
        }
        h
    } else {
        trimmed.to_owned()
    }
}
fn strip_md_ext(raw: &str) -> String {
    let slash = raw.replace('\\', "/");
    let norm = normalize_nfc(&slash);
    let base = strip_suffix_ci(&norm, ".md")
        .or_else(|| strip_suffix_ci(&norm, ".markdown"))
        .unwrap_or(norm.as_ref());
    let segs: Vec<String> = base
        .split('/')
        .filter(|s| !s.is_empty())
        .map(slugify_segment)
        .collect();
    segs.join("/")
}
fn estimate_withdrawals_batch_bytes(src: &SourceNamespace, slug: &PageSlug, count: usize) -> usize {
    if count == 0 {
        return 0;
    }
    // Strictly dominates both overlay.rs::precheck_withdrawal_bytes (16 + sum(528 + 3*src + 3*slug))
    // and validate_and_hash_withdrawal encoded bytes across v2/v1/l16 hash keys.
    let per_row = 768_usize
        .saturating_add(src.as_str().len().saturating_mul(6))
        .saturating_add(slug.as_str().len().saturating_mul(6));
    16_usize.saturating_add(count.saturating_mul(per_row))
}

fn ingest_withdrawal_from_struck(
    src: &SourceNamespace,
    slug: &PageSlug,
    raw_claim: &str,
    ts: TimestampUs,
) -> Option<FactWithdrawalInput> {
    let reason = SafeText::new("import_withdrawn").ok()?;
    if let Some(hex) = parse_withdrawn_tag(raw_claim) {
        if hex.len() == 64 {
            return Some(FactWithdrawalInput {
                source_id: src.clone(),
                subject: Some(slug.clone()),
                fp_v2: Some(hex),
                fp_v1: None,
                legacy_prefix_16: None,
                withdrawn_at_us: ts,
                reason,
            });
        }
        return Some(FactWithdrawalInput::for_legacy_prefix(
            src.clone(),
            Some(slug.clone()),
            &hex,
            ts,
            reason,
        ));
    }
    let cleaned = raw_claim.trim();
    if cleaned.is_empty() {
        return None;
    }
    Some(FactWithdrawalInput::for_claim(
        src.clone(),
        Some(slug.clone()),
        cleaned,
        ts,
        reason,
    ))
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
