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
    fact_fingerprint_v1_hex, fact_fingerprint_v2_hex, legacy_withdrawn_prefix_16,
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
    /// Record persistent `FACT_WITHDRAWALS` hashes (v2, v1, and/or legacy 16-hex prefix; zero claim text).
    RecordFactWithdrawal(FactWithdrawalInput),
    /// Atomically record many `FACT_WITHDRAWALS` entries inside one `WriteOp` (bounded by `MAX_BATCH_BYTES`).
    RecordFactWithdrawals(Vec<FactWithdrawalInput>),
    /// Record persistent `FACT_PURGES` hashes (zero claim text).
    RecordFactPurge(FactPurgeInput),
    /// Atomically record many `FACT_PURGES` entries inside one `WriteOp` (bounded by `MAX_BATCH_BYTES`).
    RecordFactPurges(Vec<FactPurgeInput>),
}

/// Atomic `FACT_WITHDRAWALS` write input (stores hashes only; zero claim text on disk).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FactWithdrawalInput {
    /// Owning source namespace.
    pub source_id: SourceNamespace,
    /// Entity slug when scoped, or `None` for source-wide `"*"` reach.
    pub subject: Option<PageSlug>,
    /// Optional 64-hex PostgreSQL v2 fingerprint.
    pub fp_v2: Option<String>,
    /// Optional 64-hex PostgreSQL v1 fingerprint.
    pub fp_v1: Option<String>,
    /// Optional 16-hex legacy `#12087` struck prefix.
    pub legacy_prefix_16: Option<String>,
    /// UTC withdrawal timestamp.
    pub withdrawn_at_us: TimestampUs,
    /// Short reason tag.
    pub reason: SafeText,
}

impl FactWithdrawalInput {
    /// Constructs a withdrawal entry covering PG v2, PG v1, and legacy `#12087` 16-hex hashes.
    pub fn for_claim(
        source_id: SourceNamespace,
        subject: Option<PageSlug>,
        claim: &str,
        withdrawn_at_us: TimestampUs,
        reason: SafeText,
    ) -> Self {
        Self {
            source_id,
            subject,
            fp_v2: Some(fact_fingerprint_v2_hex(claim)),
            fp_v1: Some(fact_fingerprint_v1_hex(claim)),
            legacy_prefix_16: Some(legacy_withdrawn_prefix_16(claim)),
            withdrawn_at_us,
            reason,
        }
    }
    /// Constructs a withdrawal entry for a backfilled legacy `#12087` 16-hex struck tag.
    pub fn for_legacy_prefix(
        source_id: SourceNamespace,
        subject: Option<PageSlug>,
        prefix_16: &str,
        withdrawn_at_us: TimestampUs,
        reason: SafeText,
    ) -> Self {
        Self {
            source_id,
            subject,
            fp_v2: None,
            fp_v1: None,
            legacy_prefix_16: Some(prefix_16.to_ascii_lowercase()),
            withdrawn_at_us,
            reason,
        }
    }
    pub(crate) fn hash_keys(&self) -> Vec<String> {
        let mut out = Vec::with_capacity(3);
        if let Some(ref v2) = self.fp_v2 {
            out.push(format!("v2:{}", v2.to_ascii_lowercase()));
        }
        if let Some(ref v1) = self.fp_v1 {
            out.push(format!("v1:{}", v1.to_ascii_lowercase()));
        }
        if let Some(ref l16) = self.legacy_prefix_16 {
            out.push(format!("l16:{}", l16.to_ascii_lowercase()));
        }
        out
    }
}

/// Atomic `FACT_PURGES` write input (stores hashes only; zero claim text on disk).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FactPurgeInput {
    /// Owning source namespace.
    pub source_id: SourceNamespace,
    /// Entity slug when scoped, or `None` for source-wide `"*"` reach.
    pub subject: Option<PageSlug>,
    /// Optional 64-hex PostgreSQL v2 fingerprint.
    pub fp_v2: Option<String>,
    /// Optional 64-hex PostgreSQL v1 fingerprint.
    pub fp_v1: Option<String>,
    /// Optional 16-hex legacy `#12087` prefix.
    pub legacy_prefix_16: Option<String>,
    /// UTC purge timestamp.
    pub purged_at_us: TimestampUs,
}

impl FactPurgeInput {
    /// Constructs a purge tombstone covering PG v2, PG v1, and legacy 16-hex hashes.
    pub fn for_claim(
        source_id: SourceNamespace,
        subject: Option<PageSlug>,
        claim: &str,
        purged_at_us: TimestampUs,
    ) -> Self {
        Self {
            source_id,
            subject,
            fp_v2: Some(fact_fingerprint_v2_hex(claim)),
            fp_v1: Some(fact_fingerprint_v1_hex(claim)),
            legacy_prefix_16: Some(legacy_withdrawn_prefix_16(claim)),
            purged_at_us,
        }
    }
    pub(crate) fn hash_keys(&self) -> Vec<String> {
        let mut out = Vec::with_capacity(3);
        if let Some(ref v2) = self.fp_v2 {
            out.push(format!("v2:{}", v2.to_ascii_lowercase()));
        }
        if let Some(ref v1) = self.fp_v1 {
            out.push(format!("v1:{}", v1.to_ascii_lowercase()));
        }
        if let Some(ref l16) = self.legacy_prefix_16 {
            out.push(format!("l16:{}", l16.to_ascii_lowercase()));
        }
        out
    }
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

    /// Validates all structural, encoding, and byte-cap invariants on this batch purely in memory (zero DB access).
    pub fn validate_pure(&self) -> Res<()> {
        let _ = self.validate()?;
        Ok(())
    }

    /// Validates a single op purely in memory and returns its conservative batch byte budget
    /// (`max(raw_bytes, encoded_bytes)`) for O(N) batch packing without quadratic re-encoding.
    pub fn validated_op_budget(op: &WriteOp) -> Res<usize> {
        let raw = precheck_raw_op_bytes(op)?;
        let mut hasher = Sha256::new();
        let (_, enc) = validate_single_op(op, &mut hasher)?;
        Ok(raw.max(enc))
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
    RecordFactWithdrawal(&'a FactWithdrawalInput),
    RecordFactWithdrawals(&'a [FactWithdrawalInput]),
    RecordFactPurge(&'a FactPurgeInput),
    RecordFactPurges(&'a [FactPurgeInput]),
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

fn sat_sum(ns: &[usize]) -> usize {
    ns.iter().copied().fold(0, usize::saturating_add)
}

fn precheck_raw_op_bytes(op: &WriteOp) -> Res<usize> {
    match op {
        WriteOp::UpsertPage(p) => {
            let (sl, tl, pt) = (
                p.slug.as_str().len(),
                p.title.as_str().len(),
                p.page_type.as_str().len(),
            );
            check_row_cap("body", p.body.len(), MAX_DECODE_BLOB_BYTES)?;
            for (lbl, len) in [("title", tl), ("slug", sl), ("page_type", pt)] {
                check_row_cap(lbl, len, MAX_DECODE_STRING_BYTES)?;
            }
            let mo = p.member_owner_id.as_ref().map_or(0, |m| m.as_str().len());
            let meta_raw = sat_sum(&[p.source_id.as_str().len(), sl, tl, pt, mo]);
            check_row_cap("PAGE_META", meta_raw, MAX_DECODE_STRING_BYTES)?;
            let sum_ps = |ps: &[gbrain_next_domain::Principal]| {
                ps.iter().fold(0_usize, |a, r| {
                    a.saturating_add(r.as_str().len().saturating_add(4))
                })
            };
            let rules_n = p.policy.folder_rule_ids.iter().fold(0_usize, |a, r| {
                a.saturating_add(r.as_str().len().saturating_add(4))
            });
            let readers_n = match &p.policy.page_readers {
                gbrain_next_domain::PageReaders::AllowList(ps) => sum_ps(ps),
                _ => 0,
            };
            let pol_n = sat_sum(&[
                p.policy.source_id.as_str().len(),
                rules_n,
                readers_n,
                sum_ps(&p.policy.derived_origin_labelled_for),
            ]);
            check_row_cap("policy", pol_n, MAX_DECODE_STRING_BYTES)?;
            let mut n = sat_sum(&[
                64,
                pol_n,
                p.body.len(),
                meta_raw,
                p.chunks.len().saturating_mul(24),
                p.sections.len().saturating_mul(32),
            ]);
            for a in &p.aliases {
                check_row_cap("alias", a.as_str().len(), MAX_DECODE_STRING_BYTES)?;
                n = n.saturating_add(a.as_str().len().saturating_add(8));
            }
            for l in &p.links {
                let lb = sat_sum(&[
                    l.link_type.as_str().len(),
                    l.to_source.as_str().len(),
                    l.to_slug.as_str().len(),
                    32,
                ]);
                check_row_cap("LinkRow", lb, MAX_DECODE_STRING_BYTES)?;
                n = n.saturating_add(lb);
            }
            Ok(n)
        }
        WriteOp::SoftDeletePage { .. } | WriteOp::PurgePage { .. } => Ok(32),
        WriteOp::RecordBatchReceipt(r) => {
            let rl = r.run_id.as_str().len();
            check_row_cap("run_id", rl, MAX_DECODE_STRING_BYTES)?;
            Ok(sat_sum(&[64, rl, r.source_id.as_str().len()]))
        }
        WriteOp::UpdateSourceManifest(m) => Ok(48_usize.saturating_add(m.source_id.as_str().len())),
        WriteOp::RecordExtractionStatus(e) => {
            let (dl, det) = (
                e.doc_id.as_str().len(),
                e.detail.as_ref().map_or(0, |d| d.as_str().len()),
            );
            check_row_cap("doc_id", dl, MAX_DECODE_STRING_BYTES)?;
            check_row_cap("detail", det, MAX_DECODE_STRING_BYTES)?;
            let row_raw = sat_sum(&[e.source_id.as_str().len(), dl, det]);
            check_row_cap("ExtractionLedgerRow", row_raw, MAX_DECODE_STRING_BYTES)?;
            Ok(64_usize.saturating_add(row_raw))
        }
        WriteOp::RecordFactWithdrawal(w) => precheck_withdrawal_bytes(w),
        WriteOp::RecordFactWithdrawals(ws) => {
            let mut total = 16_usize;
            for w in ws {
                total = total.saturating_add(precheck_withdrawal_bytes(w)?);
                check_row_cap("MAX_BATCH_BYTES", total, MAX_BATCH_BYTES)?;
            }
            Ok(total)
        }
        WriteOp::RecordFactPurge(p) => Ok(precheck_purge_bytes(p)),
        WriteOp::RecordFactPurges(ps) => {
            let mut total = 16_usize;
            for p in ps {
                total = total.saturating_add(precheck_purge_bytes(p));
                check_row_cap("MAX_BATCH_BYTES", total, MAX_BATCH_BYTES)?;
            }
            Ok(total)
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
                deleted_at_us: Some(
                    TimestampUs::new(gbrain_next_domain::MIN_SAFE_I64).expect("min safe"),
                ),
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
        WriteOp::RecordFactWithdrawal(w) => {
            hasher.update([7_u8]);
            let bytes = validate_and_hash_withdrawal(w, hasher)?;
            Ok((StagedOp::RecordFactWithdrawal(w), bytes))
        }
        WriteOp::RecordFactWithdrawals(ws) => {
            hasher.update([9_u8]);
            hasher.update((ws.len() as u32).to_le_bytes());
            let mut bytes = 16_usize;
            for w in ws {
                bytes = bytes.saturating_add(validate_and_hash_withdrawal(w, hasher)?);
                check_row_cap("MAX_BATCH_BYTES", bytes, MAX_BATCH_BYTES)?;
            }
            Ok((StagedOp::RecordFactWithdrawals(ws.as_slice()), bytes))
        }
        WriteOp::RecordFactPurge(p) => {
            hasher.update([8_u8]);
            let bytes = validate_and_hash_purge(p, hasher)?;
            Ok((StagedOp::RecordFactPurge(p), bytes))
        }
        WriteOp::RecordFactPurges(ps) => {
            hasher.update([10_u8]);
            hasher.update((ps.len() as u32).to_le_bytes());
            let mut bytes = 16_usize;
            for p in ps {
                bytes = bytes.saturating_add(validate_and_hash_purge(p, hasher)?);
                check_row_cap("MAX_BATCH_BYTES", bytes, MAX_BATCH_BYTES)?;
            }
            Ok((StagedOp::RecordFactPurges(ps.as_slice()), bytes))
        }
    }
}

fn precheck_withdrawal_bytes(w: &FactWithdrawalInput) -> Res<usize> {
    check_row_cap("reason", w.reason.as_str().len(), MAX_DECODE_STRING_BYTES)?;
    Ok(160_usize
        .saturating_add(w.source_id.as_str().len())
        .saturating_add(w.subject.as_ref().map_or(1, |s| s.as_str().len()))
        .saturating_add(w.reason.as_str().len())
        .saturating_mul(3))
}

fn precheck_purge_bytes(p: &FactPurgeInput) -> usize {
    160_usize
        .saturating_add(p.source_id.as_str().len())
        .saturating_add(p.subject.as_ref().map_or(1, |s| s.as_str().len()))
        .saturating_mul(3)
}

fn validate_and_hash_withdrawal(w: &FactWithdrawalInput, hasher: &mut Sha256) -> Res<usize> {
    validate_fact_hashes(
        w.fp_v2.as_deref(),
        w.fp_v1.as_deref(),
        w.legacy_prefix_16.as_deref(),
    )?;
    // Exclude wall-clock withdrawn_at_us from request_sha256 so idempotent retries replay cleanly.
    hasher.update(w.source_id.as_str().as_bytes());
    hasher.update([0_u8]);
    match &w.subject {
        None => hasher.update([1_u8]),
        Some(s) => {
            hasher.update([2_u8]);
            hasher.update(s.as_str().as_bytes());
        }
    }
    hasher.update([0_u8]);
    let hks = w.hash_keys();
    let mut total = 0_usize;
    for hk in &hks {
        hasher.update(hk.as_bytes());
        hasher.update([0_u8]);
        let enc = crate::schema::FactWithdrawalRow {
            source_id: w.source_id.clone(),
            subject: w.subject.clone(),
            fact_hash: hk.clone(),
            withdrawn_at_us: w.withdrawn_at_us,
            reason: w.reason.clone(),
        }
        .encode();
        check_row_cap("FactWithdrawalRow", enc.len(), MAX_DECODE_STRING_BYTES)?;
        let key_len = w.source_id.as_str().len()
            + w.subject.as_ref().map_or(0, |s| s.as_str().len())
            + hk.len()
            + 3;
        total = total.saturating_add(key_len).saturating_add(enc.len());
    }
    hasher.update(w.reason.as_str().as_bytes());
    hasher.update([0_u8]);
    Ok(total.max(64))
}

fn validate_and_hash_purge(p: &FactPurgeInput, hasher: &mut Sha256) -> Res<usize> {
    validate_fact_hashes(
        p.fp_v2.as_deref(),
        p.fp_v1.as_deref(),
        p.legacy_prefix_16.as_deref(),
    )?;
    // Exclude wall-clock purged_at_us from request_sha256 so idempotent retries replay cleanly.
    hasher.update(p.source_id.as_str().as_bytes());
    hasher.update([0_u8]);
    match &p.subject {
        None => hasher.update([1_u8]),
        Some(s) => {
            hasher.update([2_u8]);
            hasher.update(s.as_str().as_bytes());
        }
    }
    hasher.update([0_u8]);
    let hks = p.hash_keys();
    let mut total = 0_usize;
    for hk in &hks {
        hasher.update(hk.as_bytes());
        hasher.update([0_u8]);
        let enc = crate::schema::FactPurgeRow {
            source_id: p.source_id.clone(),
            subject: p.subject.clone(),
            fact_hash: hk.clone(),
            purged_at_us: p.purged_at_us,
        }
        .encode();
        check_row_cap("FactPurgeRow", enc.len(), MAX_DECODE_STRING_BYTES)?;
        let key_len = p.source_id.as_str().len()
            + p.subject.as_ref().map_or(0, |s| s.as_str().len())
            + hk.len()
            + 3;
        total = total.saturating_add(key_len).saturating_add(enc.len());
    }
    Ok(total.max(64))
}

pub(crate) fn validate_fact_hashes(
    fp_v2: Option<&str>,
    fp_v1: Option<&str>,
    legacy_16: Option<&str>,
) -> Res<()> {
    if fp_v2.is_none() && fp_v1.is_none() && legacy_16.is_none() {
        return Err(StorageError::invalid_argument(
            "fact_hash",
            "at least one fingerprint hash or legacy prefix is required",
        ));
    }
    let is_hex = |s: &str, len: usize| s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit());
    if let Some(h) = fp_v2
        && !is_hex(h, 64)
    {
        return Err(StorageError::invalid_argument(
            "fp_v2",
            "expected 64-char hex SHA-256",
        ));
    }
    if let Some(h) = fp_v1
        && !is_hex(h, 64)
    {
        return Err(StorageError::invalid_argument(
            "fp_v1",
            "expected 64-char hex SHA-256",
        ));
    }
    if let Some(h) = legacy_16
        && !is_hex(h, 16)
    {
        return Err(StorageError::invalid_argument(
            "legacy_prefix_16",
            "expected 16-char hex prefix",
        ));
    }
    Ok(())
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{BatchReceiptStatus, ExtractionStatus};
    use gbrain_next_domain::{Principal, TimestampUs};

    fn sample_page() -> PageWriteInput {
        let s = SourceNamespace::new("notes").unwrap();
        PageWriteInput {
            page_id: PageId::new(1).unwrap(),
            source_id: s.clone(),
            slug: PageSlug::new("p/1").unwrap(),
            title: SafeText::new("t").unwrap(),
            member_owner_id: None,
            page_type: SafeText::new("note").unwrap(),
            policy: PolicyKey::public_world(s),
            effective_date_us: TimestampUs::new(1).unwrap(),
            body: "b".into(),
            sections: Vec::new(),
            chunks: Vec::new(),
            links: Vec::new(),
            aliases: Vec::new(),
        }
    }

    #[test]
    fn precheck_raw_op_bytes_rejects_oversized_fields_before_encode() {
        let huge = SafeText::new("x".repeat(MAX_DECODE_STRING_BYTES + 1)).unwrap();
        let mut p1 = sample_page();
        p1.page_type = huge.clone();
        assert!(matches!(
            precheck_raw_op_bytes(&WriteOp::UpsertPage(Box::new(p1))),
            Err(StorageError::BatchLimitExceeded { .. })
        ));
        let mut p2 = sample_page();
        p2.policy.derived_origin_labelled_for =
            vec![Principal::new("member:alice").unwrap(); 20_000];
        assert!(matches!(
            precheck_raw_op_bytes(&WriteOp::UpsertPage(Box::new(p2))),
            Err(StorageError::BatchLimitExceeded { .. })
        ));
        let ext_doc = ExtractionLedgerRow {
            source_id: SourceNamespace::new("notes").unwrap(),
            doc_id: huge.clone(),
            status: ExtractionStatus::Extracted,
            updated_at_us: TimestampUs::new(1).unwrap(),
            detail: None,
        };
        assert!(matches!(
            precheck_raw_op_bytes(&WriteOp::RecordExtractionStatus(ext_doc)),
            Err(StorageError::BatchLimitExceeded { .. })
        ));
        let ext_det = ExtractionLedgerRow {
            source_id: SourceNamespace::new("notes").unwrap(),
            doc_id: SafeText::new("d1").unwrap(),
            status: ExtractionStatus::Failed,
            updated_at_us: TimestampUs::new(1).unwrap(),
            detail: Some(huge.clone()),
        };
        assert!(matches!(
            precheck_raw_op_bytes(&WriteOp::RecordExtractionStatus(ext_det)),
            Err(StorageError::BatchLimitExceeded { .. })
        ));
        let rec = BatchReceipt {
            source_id: SourceNamespace::new("notes").unwrap(),
            run_id: huge,
            batch_index: 0,
            expected_batches: 1,
            item_count: 1,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: TimestampUs::new(1).unwrap(),
        };
        assert!(matches!(
            precheck_raw_op_bytes(&WriteOp::RecordBatchReceipt(rec)),
            Err(StorageError::BatchLimitExceeded { .. })
        ));
    }

    #[test]
    fn validated_op_budget_dominates_raw_and_encoded_and_rejects_invalid_ops() {
        let valid = WriteOp::UpsertPage(Box::new(PageWriteInput {
            page_id: PageId::new(1).unwrap(),
            source_id: SourceNamespace::new("notes").unwrap(),
            slug: PageSlug::new("budget-ok").unwrap(),
            title: SafeText::new("Budget OK").unwrap(),
            member_owner_id: None,
            page_type: SafeText::new("note").unwrap(),
            policy: PolicyKey::public_world(SourceNamespace::new("notes").unwrap()),
            effective_date_us: TimestampUs::new(1).unwrap(),
            body: "hello budget world".into(),
            sections: vec![SectionSpan {
                section_id: 0,
                byte_start: 0,
                byte_end: 18,
            }],
            chunks: vec![ChunkWriteInput {
                chunk_id: ChunkId::new(1).unwrap(),
                section_id: 0,
                byte_start: 0,
                byte_end: 18,
                doc_len: 3,
            }],
            links: vec![],
            aliases: vec![SafeText::new("Budget Alias").unwrap()],
        }));
        let budget = WriteBatch::validated_op_budget(&valid).unwrap();
        let raw = precheck_raw_op_bytes(&valid).unwrap();
        let mut hasher = Sha256::new();
        let (_, enc) = validate_single_op(&valid, &mut hasher).unwrap();
        assert!(budget >= raw && budget >= enc);

        let bad_utf8 = WriteOp::UpsertPage(Box::new(PageWriteInput {
            page_id: PageId::new(2).unwrap(),
            source_id: SourceNamespace::new("notes").unwrap(),
            slug: PageSlug::new("budget-bad-utf8").unwrap(),
            title: SafeText::new("Bad UTF-8").unwrap(),
            member_owner_id: None,
            page_type: SafeText::new("note").unwrap(),
            policy: PolicyKey::public_world(SourceNamespace::new("notes").unwrap()),
            effective_date_us: TimestampUs::new(1).unwrap(),
            body: "é".into(),
            sections: vec![SectionSpan {
                section_id: 0,
                byte_start: 0,
                byte_end: 2,
            }],
            chunks: vec![ChunkWriteInput {
                chunk_id: ChunkId::new(2).unwrap(),
                section_id: 0,
                byte_start: 0,
                byte_end: 1,
                doc_len: 1,
            }],
            links: vec![],
            aliases: vec![],
        }));
        assert!(matches!(
            WriteBatch::validated_op_budget(&bad_utf8),
            Err(StorageError::InvalidArgument { .. })
        ));

        let huge = SafeText::new("x".repeat(MAX_DECODE_STRING_BYTES + 1)).unwrap();
        let bad_huge = WriteOp::RecordBatchReceipt(BatchReceipt {
            source_id: SourceNamespace::new("notes").unwrap(),
            run_id: huge,
            batch_index: 0,
            expected_batches: 1,
            item_count: 1,
            status: BatchReceiptStatus::Committed,
            recorded_at_us: TimestampUs::new(1).unwrap(),
        });
        assert!(matches!(
            WriteBatch::validated_op_budget(&bad_huge),
            Err(StorageError::BatchLimitExceeded { .. })
        ));
    }
}
