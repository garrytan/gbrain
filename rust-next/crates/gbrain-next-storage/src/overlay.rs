//! Bounded `WriteOverlay` / `WriteBatch` validation and SHA-256 request fingerprinting.

use std::collections::HashSet;

use gbrain_next_domain::{
    ChunkId, MEMBER_PAGE_PREFIX, MemberId, PageId, PageSlug, RequestId, SafeText, SourceNamespace,
    TimestampUs, normalize_alias,
};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::codec::{
    MAX_DECODE_BLOB_BYTES, MAX_DECODE_STRING_BYTES, SectionSpan, encode_body_blob, encode_json_row,
    normalize_sections,
};
use crate::error::StorageError;
use crate::schema::{
    BatchReceipt, ExtractionLedgerRow, LinkRow, PageMetaRow, PolicyKey, SourceManifestRow,
};

type Res<T> = Result<T, StorageError>;

/// Maximum operations allowed in one atomic `WriteBatch`.
pub const MAX_BATCH_OPS: usize = 64;
/// Maximum total payload bytes allowed in one atomic `WriteBatch` (16 MiB).
pub const MAX_BATCH_BYTES: usize = 16 * 1024 * 1024;
/// Default cap on retained `IDEMPOTENCY_KEYS` rows.
pub const DEFAULT_MAX_IDEMPOTENCY_KEYS: usize = 100_000;
/// Default minimum retention window for `IDEMPOTENCY_KEYS` (24 hours in microseconds).
pub const DEFAULT_IDEMPOTENCY_MIN_RETENTION_US: i64 = 24 * 60 * 60 * 1_000_000;

/// Zero-duplication chunk byte-offset input.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ChunkWriteInput {
    /// Stable 53-bit chunk id.
    pub chunk_id: ChunkId,
    /// Section id inside the owning page body.
    pub section_id: u16,
    /// Inclusive UTF-8 start byte offset.
    pub byte_start: u32,
    /// Exclusive UTF-8 end byte offset.
    pub byte_end: u32,
    /// Token count for BM25 field-length normalization.
    pub doc_len: u32,
}

/// Outgoing typed link input.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LinkWriteInput {
    /// Link relation label.
    pub link_type: SafeText,
    /// Target source namespace.
    pub to_source: SourceNamespace,
    /// Target page slug.
    pub to_slug: PageSlug,
    /// UTC creation timestamp.
    pub created_at_us: TimestampUs,
}

/// Full page upsert input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageWriteInput {
    /// Stable 53-bit page id.
    pub page_id: PageId,
    /// Owning source namespace.
    pub source_id: SourceNamespace,
    /// Normalized page slug.
    pub slug: PageSlug,
    /// Page title.
    pub title: SafeText,
    /// Optional owning member id (`PAGE_META.member_owner_id`).
    pub member_owner_id: Option<MemberId>,
    /// Schema-agnostic page type tag.
    pub page_type: SafeText,
    /// Deduplicated ACL policy key (must match `source_id`).
    pub policy: PolicyKey,
    /// Effective UTC microsecond timestamp.
    pub effective_date_us: TimestampUs,
    /// Uncompressed UTF-8 page body (stored compressed per-section in `PAGE_BODIES`).
    pub body: String,
    /// Optional section byte spans partitioning `0..body.len()`.
    pub sections: Vec<SectionSpan>,
    /// Chunk byte-offset pointers (zero text duplication).
    pub chunks: Vec<ChunkWriteInput>,
    /// Outgoing typed links (replaces prior links atomically).
    pub links: Vec<LinkWriteInput>,
    /// Raw page aliases (normalized via `W186` `normalize_alias`).
    pub aliases: Vec<SafeText>,
}

/// One operation inside an atomic `WriteBatch`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WriteOp {
    /// Upsert a page and all dependent rows.
    UpsertPage(Box<PageWriteInput>),
    /// Soft-delete a page (retaining metadata with `deleted_at_us`).
    SoftDeletePage {
        /// Target page id.
        page_id: PageId,
        /// Soft-delete UTC microsecond timestamp.
        deleted_at_us: TimestampUs,
    },
    /// Permanently purge a page and all dependent rows.
    PurgePage {
        /// Target page id.
        page_id: PageId,
    },
    /// Record one Axis-1 multi-batch ingest receipt (`W34`).
    RecordBatchReceipt(BatchReceipt),
    /// Update an Axis-2 `SOURCE_MANIFEST` row.
    UpdateSourceManifest(SourceManifestRow),
    /// Record one Axis-2 `EXTRACTION_LEDGER` row.
    RecordExtractionStatus(ExtractionLedgerRow),
}

/// Bounded atomic batch request validated before opening `redb::WriteTransaction`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteBatch {
    /// Required idempotency key persisted atomically in the same transaction.
    pub request_id: RequestId,
    /// Ordered operations applied sequentially in one ACID commit.
    pub ops: Vec<WriteOp>,
}

impl WriteBatch {
    /// Creates an empty batch for `request_id`.
    pub const fn new(request_id: RequestId) -> Self {
        Self {
            request_id,
            ops: Vec::new(),
        }
    }
    /// Appends an operation to this batch.
    #[must_use]
    pub fn push(mut self, op: WriteOp) -> Self {
        self.ops.push(op);
        self
    }

    pub(crate) fn validate(&self) -> Res<ValidatedBatch<'_>> {
        if self.ops.is_empty() {
            return Err(StorageError::invalid_argument(
                "ops",
                "WriteBatch must be non-empty",
            ));
        }
        if self.ops.len() > MAX_BATCH_OPS {
            return Err(StorageError::BatchLimitExceeded {
                message: format!("{} ops > MAX_BATCH_OPS ({MAX_BATCH_OPS})", self.ops.len()),
            });
        }
        let mut raw_total = self.request_id.as_str().len();
        for op in &self.ops {
            raw_total = raw_total.saturating_add(precheck_raw_op_bytes(op)?);
            check_row_cap("MAX_BATCH_BYTES", raw_total, MAX_BATCH_BYTES)?;
        }
        let (mut total_bytes, mut staged, mut hasher) = (
            self.request_id.as_str().len(),
            Vec::with_capacity(self.ops.len()),
            Sha256::new(),
        );
        hasher.update(b"gbrain-next-batch-v1\n");
        hasher.update((self.ops.len() as u32).to_le_bytes());

        for op in &self.ops {
            let (st, op_bytes) = validate_single_op(op, &mut hasher)?;
            total_bytes = total_bytes.saturating_add(op_bytes);
            check_row_cap("MAX_BATCH_BYTES", total_bytes, MAX_BATCH_BYTES)?;
            staged.push(st);
        }
        Ok(ValidatedBatch {
            request_id: &self.request_id,
            request_sha256: hasher.finalize().into(),
            ops: staged,
        })
    }
}

pub(crate) struct ValidatedBatch<'a> {
    pub request_id: &'a RequestId,
    pub request_sha256: [u8; 32],
    pub ops: Vec<StagedOp<'a>>,
}

pub(crate) enum StagedOp<'a> {
    UpsertPage(StagedUpsert<'a>),
    SoftDeletePage {
        page_id: PageId,
        deleted_at_us: TimestampUs,
    },
    PurgePage {
        page_id: PageId,
    },
    RecordBatchReceipt(&'a BatchReceipt),
    UpdateSourceManifest(&'a SourceManifestRow),
    RecordExtractionStatus(&'a ExtractionLedgerRow),
}

pub(crate) struct StagedUpsert<'a> {
    pub page: &'a PageWriteInput,
    pub member_owner_id: Option<MemberId>,
    pub policy_bytes: Vec<u8>,
    pub body_len: u32,
    pub compressed_body_blob: Vec<u8>,
    pub normalized_aliases: Vec<(String, &'a SafeText)>,
}

fn check_row_cap(label: &str, len: usize, cap: usize) -> Res<()> {
    if len > cap {
        return Err(StorageError::BatchLimitExceeded {
            message: format!("{label} {len}B > {cap}B"),
        });
    }
    Ok(())
}

fn precheck_raw_op_bytes(op: &WriteOp) -> Res<usize> {
    match op {
        WriteOp::UpsertPage(p) => {
            check_row_cap("body", p.body.len(), MAX_DECODE_BLOB_BYTES)?;
            check_row_cap("title", p.title.as_str().len(), MAX_DECODE_STRING_BYTES)?;
            check_row_cap("slug", p.slug.as_str().len(), MAX_DECODE_STRING_BYTES)?;
            let pol_n = p.policy.folder_rule_ids.len().saturating_mul(16)
                + match &p.policy.page_readers {
                    gbrain_next_domain::PageReaders::AllowList(ps) => {
                        ps.iter().map(|r| r.as_str().len() + 4).sum::<usize>()
                    }
                    _ => 0,
                };
            check_row_cap("policy", pol_n, MAX_DECODE_STRING_BYTES)?;
            let mut n = 64_usize
                .saturating_add(
                    pol_n + p.body.len() + p.slug.as_str().len() + p.title.as_str().len(),
                )
                .saturating_add(p.chunks.len().saturating_mul(24))
                .saturating_add(p.sections.len().saturating_mul(32));
            for a in &p.aliases {
                check_row_cap("alias", a.as_str().len(), MAX_DECODE_STRING_BYTES)?;
                n = n.saturating_add(a.as_str().len() + 8);
            }
            for l in &p.links {
                let lb = l.link_type.as_str().len()
                    + l.to_source.as_str().len()
                    + l.to_slug.as_str().len()
                    + 32;
                check_row_cap("LinkRow", lb, MAX_DECODE_STRING_BYTES)?;
                n = n.saturating_add(lb);
            }
            Ok(n)
        }
        WriteOp::SoftDeletePage { .. } | WriteOp::PurgePage { .. } => Ok(32),
        WriteOp::RecordBatchReceipt(r) => {
            Ok(64 + r.run_id.as_str().len() + r.source_id.as_str().len())
        }
        WriteOp::UpdateSourceManifest(m) => Ok(48 + m.source_id.as_str().len()),
        WriteOp::RecordExtractionStatus(e) => {
            Ok(64 + e.detail.as_ref().map_or(0, |d| d.as_str().len()))
        }
    }
}

fn validate_single_op<'a>(op: &'a WriteOp, hasher: &mut Sha256) -> Res<(StagedOp<'a>, usize)> {
    match op {
        WriteOp::UpsertPage(p) => {
            if p.policy.source_id != p.source_id {
                return Err(StorageError::invalid_argument(
                    "policy.source_id",
                    "must match page source_id",
                ));
            }
            let member_owner_id = resolve_member_owner(&p.slug, p.member_owner_id.as_ref())?;
            let spans = normalize_sections(&p.body, &p.sections)?;
            let sec_ids: HashSet<u16> = spans.iter().map(|s| s.section_id).collect();
            let (mut seen_chunks, body_len) =
                (HashSet::with_capacity(p.chunks.len()), p.body.len() as u32);
            for c in &p.chunks {
                if !seen_chunks.insert(c.chunk_id)
                    || !sec_ids.contains(&c.section_id)
                    || c.byte_start > c.byte_end
                    || c.byte_end > body_len
                    || !p.body.is_char_boundary(c.byte_start as usize)
                    || !p.body.is_char_boundary(c.byte_end as usize)
                {
                    return Err(StorageError::invalid_argument(
                        "chunks",
                        "duplicate chunk_id or invalid UTF-8 range",
                    ));
                }
            }
            let compressed_body_blob = encode_body_blob(&p.body, &spans)?;
            let (mut norm_seen, mut normalized_aliases) = (
                HashSet::with_capacity(p.aliases.len()),
                Vec::with_capacity(p.aliases.len()),
            );
            for raw in &p.aliases {
                let norm = normalize_alias(raw.as_str());
                if norm.is_empty() {
                    return Err(StorageError::invalid_argument(
                        "aliases",
                        "alias normalizes to empty",
                    ));
                }
                if norm_seen.insert(norm.clone()) {
                    normalized_aliases.push((norm, raw));
                }
            }
            let policy_bytes = p.policy.encode();
            check_row_cap("policy", policy_bytes.len(), MAX_DECODE_STRING_BYTES)?;
            let meta_len = PageMetaRow {
                dense_slot: u32::MAX,
                page_id: p.page_id,
                source_id: p.source_id.clone(),
                slug: p.slug.clone(),
                title: p.title.clone(),
                member_owner_id: member_owner_id.clone(),
                page_type: p.page_type.clone(),
                acl_ref: gbrain_next_domain::AclRef(u32::MAX),
                effective_date_us: p.effective_date_us,
                deleted_at_us: Some(p.effective_date_us),
                revision: u64::MAX,
                body_len,
                chunk_count: p.chunks.len() as u32,
            }
            .encode()
            .len();
            check_row_cap("PAGE_META", meta_len, MAX_DECODE_STRING_BYTES)?;
            let mut links_bytes = 0_usize;
            for l in &p.links {
                let lb = LinkRow {
                    from_slot: u32::MAX,
                    link_type: l.link_type.clone(),
                    to_source: l.to_source.clone(),
                    to_slug: l.to_slug.clone(),
                    created_at_us: l.created_at_us,
                }
                .encode()
                .len();
                check_row_cap("LinkRow", lb, MAX_DECODE_STRING_BYTES)?;
                links_bytes = links_bytes.saturating_add(lb);
            }
            let norms: Vec<&str> = normalized_aliases.iter().map(|(n, _)| n.as_str()).collect();
            let norm_bytes = encode_json_row(&norms).len();
            check_row_cap("PAGE_ALIASES", norm_bytes, MAX_DECODE_BLOB_BYTES)?;
            let raw_ab = p
                .aliases
                .iter()
                .fold(0_usize, |a, s| a.saturating_add(s.as_str().len() + 8));
            let op_bytes = 64_usize
                .saturating_add(
                    meta_len
                        + policy_bytes.len()
                        + p.body.len()
                        + links_bytes
                        + norm_bytes.max(raw_ab),
                )
                .saturating_add(p.chunks.len().saturating_mul(24));
            hasher.update([1_u8]);
            hasher.update((compressed_body_blob.len() as u64).to_le_bytes());
            hasher.update(&compressed_body_blob);
            hasher.update(encode_json_row(&(
                p.page_id,
                &p.source_id,
                &p.slug,
                &p.title,
                member_owner_id.as_ref(),
                &p.page_type,
                &policy_bytes,
                p.effective_date_us,
                &p.chunks,
                &p.links,
                &normalized_aliases,
            )));
            Ok((
                StagedOp::UpsertPage(StagedUpsert {
                    page: p,
                    member_owner_id,
                    policy_bytes,
                    body_len,
                    compressed_body_blob,
                    normalized_aliases,
                }),
                op_bytes,
            ))
        }
        WriteOp::SoftDeletePage {
            page_id,
            deleted_at_us,
        } => {
            hasher.update([2_u8]);
            hasher.update(page_id.get().to_le_bytes());
            hasher.update(deleted_at_us.get().to_le_bytes());
            Ok((
                StagedOp::SoftDeletePage {
                    page_id: *page_id,
                    deleted_at_us: *deleted_at_us,
                },
                32,
            ))
        }
        WriteOp::PurgePage { page_id } => {
            hasher.update([3_u8]);
            hasher.update(page_id.get().to_le_bytes());
            Ok((StagedOp::PurgePage { page_id: *page_id }, 32))
        }
        WriteOp::RecordBatchReceipt(r) => {
            if r.expected_batches == 0 || r.batch_index >= r.expected_batches {
                return Err(StorageError::invalid_argument(
                    "batch_receipt",
                    "require 0 <= batch_index < expected_batches",
                ));
            }
            let enc = r.encode();
            check_row_cap("BatchReceipt", enc.len(), MAX_DECODE_STRING_BYTES)?;
            hasher.update([4_u8]);
            hasher.update(&enc);
            Ok((StagedOp::RecordBatchReceipt(r), 64 + enc.len()))
        }
        WriteOp::UpdateSourceManifest(m) => {
            let enc = m.encode();
            check_row_cap("SourceManifestRow", enc.len(), MAX_DECODE_STRING_BYTES)?;
            hasher.update([5_u8]);
            hasher.update(&enc);
            Ok((StagedOp::UpdateSourceManifest(m), 48 + enc.len()))
        }
        WriteOp::RecordExtractionStatus(e) => {
            let enc = e.encode();
            check_row_cap("ExtractionLedgerRow", enc.len(), MAX_DECODE_STRING_BYTES)?;
            hasher.update([6_u8]);
            hasher.update(&enc);
            Ok((StagedOp::RecordExtractionStatus(e), 64 + enc.len()))
        }
    }
}

fn resolve_member_owner(slug: &PageSlug, explicit: Option<&MemberId>) -> Res<Option<MemberId>> {
    if let Some(rest) = slug.as_str().strip_prefix(MEMBER_PAGE_PREFIX)
        && !rest.is_empty()
        && !rest.contains('/')
    {
        let inferred = MemberId::new(rest).map_err(StorageError::from)?;
        if let Some(e) = explicit
            && e != &inferred
        {
            return Err(StorageError::invalid_argument(
                "member_owner_id",
                "must match memory/members/<id> slug",
            ));
        }
        return Ok(Some(inferred));
    }
    Ok(explicit.cloned())
}
