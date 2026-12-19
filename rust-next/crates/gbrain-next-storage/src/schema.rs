//! Persistent `redb 5.0.1` table definitions and compact row codecs for `gbrain-next-storage`.

use gbrain_next_domain::{
    AclRef, ChunkId, ChunkPolicyMeta, MemberId, PageId, PageReaders, PageSlug, Principal,
    QualifiedRuleId, SafeText, SourceNamespace, TimestampUs, legacy_claim_fingerprint_v0,
    pg_fact_normalize, pg_fact_normalize_v1,
};
use redb::TableDefinition;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::codec::{
    Decoder, Encoder, MAX_DECODE_BLOB_BYTES, MAX_DECODE_STRING_BYTES, decode_json_row,
    encode_json_row,
};
use crate::error::StorageError;

/// On-disk store format version (v1 fail-closed fence).
pub const STORE_FORMAT_VERSION: u32 = 1;
/// Authoritative format magic header inside `META_SCHEMA["format"]`.
pub const STORE_FORMAT_MAGIC: &[u8] = b"GBRAIN-NEXT-STORE-V1";
/// Format metadata key in `META_SCHEMA`.
pub const META_KEY_FORMAT: &str = "format";
pub(crate) const META_KEY_COUNTERS: &str = "counters";
/// Additive one-time backfill completion marker in `META_SCHEMA` (preserves `STORE_FORMAT_VERSION = 1`).
pub const META_KEY_WITHDRAWALS_BACKFILL: &str = "fact_withdrawals_backfill_v1";

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub(crate) struct StoreCounters {
    pub epoch: u64,
    pub next_slot: u32,
    pub next_acl_ref: u32,
    pub next_idem_seq: u64,
    #[serde(default)]
    pub next_w34_run_seq: u64,
}

/// Authoritative store metadata table.
pub const META_SCHEMA: TableDefinition<&str, &[u8]> = TableDefinition::new("meta_schema");
/// Compact uncompressed page metadata table (`dense_slot -> PageMetaRow`).
pub const PAGE_META: TableDefinition<u32, &[u8]> = TableDefinition::new("page_meta");
/// Single-copy per-section `lz4_flex` compressed bodies (`dense_slot -> blob`).
pub const PAGE_BODIES: TableDefinition<u32, &[u8]> = TableDefinition::new("page_bodies");
/// Sparse 53-bit `PageId` -> dense `u32` slot table.
pub const PAGE_ID_TO_SLOT: TableDefinition<u64, u32> = TableDefinition::new("page_id_to_slot");
/// Byte-ordered `[source_id, 0x00, slug]` -> `dense_slot` table.
pub const SLUG_INDEX: TableDefinition<&[u8], u32> = TableDefinition::new("slug_index");
/// Deduplicated ACL policy table (`AclRef -> PolicyKey`, O(unique policies)).
pub const POLICY_SETS: TableDefinition<u32, &[u8]> = TableDefinition::new("policy_sets");
pub(crate) const POLICY_KEY_TO_REF: TableDefinition<&[u8], u32> =
    TableDefinition::new("policy_key_to_ref");
/// Zero-duplication chunk pointer table (`ChunkId -> 18B ChunkRow`).
pub const CHUNKS: TableDefinition<u64, &[u8]> = TableDefinition::new("chunks");
pub(crate) const PAGE_CHUNKS: TableDefinition<u32, &[u8]> = TableDefinition::new("page_chunks");
/// Monotonic commit-epoch log for M2a-2 `rust_bm25`.
pub const INDEX_LOG: TableDefinition<u64, &[u8]> = TableDefinition::new("index_log");
/// Atomic same-tx idempotency records (`request_id -> 60B IdempotencyRecord`).
pub const IDEMPOTENCY_KEYS: TableDefinition<&str, &[u8]> = TableDefinition::new("idempotency_keys");
pub(crate) const IDEMPOTENCY_ORDER: TableDefinition<u64, &str> =
    TableDefinition::new("idempotency_order");
/// Outgoing links table.
pub const LINKS: TableDefinition<&[u8], &[u8]> = TableDefinition::new("links");
/// Incoming backlinks table.
pub const BACKLINKS: TableDefinition<&[u8], &[u8]> = TableDefinition::new("backlinks");
/// Normalized Unicode aliases table (`W186`).
pub const ALIASES: TableDefinition<&[u8], &[u8]> = TableDefinition::new("aliases");
pub(crate) const PAGE_ALIASES: TableDefinition<u32, &[u8]> = TableDefinition::new("page_aliases");
/// Per-batch ingest receipts (`W34` Axis 1).
pub const BATCH_RECEIPTS: TableDefinition<&[u8], &[u8]> = TableDefinition::new("batch_receipts");
/// Per-source Axis-1 coverage state (`W34`).
pub const INDEX_COVERAGE: TableDefinition<&str, &[u8]> = TableDefinition::new("index_coverage");
/// Per-source Axis-2 originating document manifest.
pub const SOURCE_MANIFEST: TableDefinition<&str, &[u8]> = TableDefinition::new("source_manifest");
/// Per-document Axis-2 extraction ledger.
pub const EXTRACTION_LEDGER: TableDefinition<&[u8], &[u8]> =
    TableDefinition::new("extraction_ledger");
/// Durable fact withdrawal fence keyed without visibility: `[source_id, 0x00, subject_or_star, 0x00, hash_key]`.
pub const FACT_WITHDRAWALS: TableDefinition<&[u8], &[u8]> =
    TableDefinition::new("fact_withdrawals");
/// Durable fact purge tombstones keyed without visibility: `[source_id, 0x00, subject_or_star, 0x00, hash_key]`.
pub const FACT_PURGES: TableDefinition<&[u8], &[u8]> = TableDefinition::new("fact_purges");

/// Authoritative v1 format fence stored in `META_SCHEMA["format"]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StoreFormatMeta {
    /// Store format version (must equal `STORE_FORMAT_VERSION`).
    pub format_version: u32,
    /// UTC creation timestamp in microseconds.
    pub created_at_us: i64,
}

impl StoreFormatMeta {
    /// Encodes format metadata with magic header.
    pub fn encode(self) -> Vec<u8> {
        let mut e = Encoder::with_capacity(STORE_FORMAT_MAGIC.len() + 12);
        e.raw(STORE_FORMAT_MAGIC);
        e.le(self.format_version.to_le_bytes());
        e.le(self.created_at_us.to_le_bytes());
        e.into_vec()
    }
    /// Decodes format metadata, validating magic header and exact length.
    pub fn decode(bytes: &[u8]) -> Result<Self, StorageError> {
        let mut d = Decoder::new(bytes);
        if d.read_exact(STORE_FORMAT_MAGIC.len())? != STORE_FORMAT_MAGIC {
            return Err(StorageError::corrupt("META_SCHEMA format magic mismatch"));
        }
        let out = Self {
            format_version: d.read_u32()?,
            created_at_us: d.read_i64()?,
        };
        d.finish()?;
        Ok(out)
    }
}

mod readers_serde {
    use super::{PageReaders, Principal};
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    #[derive(Serialize, Deserialize)]
    #[serde(tag = "k", content = "v", rename_all = "snake_case")]
    enum Wire {
        Unrestricted,
        Nobody,
        AllowList(Vec<Principal>),
    }
    pub fn serialize<S: Serializer>(r: &PageReaders, s: S) -> Result<S::Ok, S::Error> {
        match r {
            PageReaders::Unrestricted => Wire::Unrestricted.serialize(s),
            PageReaders::Nobody => Wire::Nobody.serialize(s),
            PageReaders::AllowList(ps) => Wire::AllowList(ps.clone()).serialize(s),
        }
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<PageReaders, D::Error> {
        Ok(match Wire::deserialize(d)? {
            Wire::Unrestricted => PageReaders::Unrestricted,
            Wire::Nobody => PageReaders::Nobody,
            Wire::AllowList(ps) => PageReaders::AllowList(ps),
        })
    }
}

/// Deduplicated ACL policy key persisted in `POLICY_SETS` (omits `slug` -> O(unique policies)).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyKey {
    /// Owning source namespace.
    pub source_id: SourceNamespace,
    /// Page reader policy (`Unrestricted`, `Nobody`, or `AllowList`).
    #[serde(with = "readers_serde")]
    pub page_readers: PageReaders,
    /// Folder rule ids that must all be satisfied.
    pub folder_rule_ids: Vec<QualifiedRuleId>,
    /// Whether only owner callers may read this page.
    pub owner_only: bool,
    /// Whether this page is private.
    pub is_private: bool,
    /// Whether chunks satisfy safe-chunk filtering.
    pub is_safe_chunk: bool,
    /// Whether this page is derived from another source.
    pub is_derived: bool,
    /// Whether the derived origin is restricted.
    pub derived_origin_restricted: bool,
    /// Whether derived from another member's memory.
    pub derived_from_other_member_memory: bool,
    /// Principals explicitly labelled on derived origin.
    pub derived_origin_labelled_for: Vec<Principal>,
}

impl PolicyKey {
    /// Constructs a public unrestricted policy for `source_id`.
    pub fn public_world(source_id: SourceNamespace) -> Self {
        Self {
            source_id,
            page_readers: PageReaders::Unrestricted,
            folder_rule_ids: Vec::new(),
            owner_only: false,
            is_private: false,
            is_safe_chunk: true,
            is_derived: false,
            derived_origin_restricted: false,
            derived_from_other_member_memory: false,
            derived_origin_labelled_for: Vec::new(),
        }
    }
    /// Returns a canonically sorted/deduplicated copy for deterministic deduplication.
    #[must_use]
    pub fn canonicalized(&self) -> Self {
        let mut out = self.clone();
        if let PageReaders::AllowList(ref mut ps) = out.page_readers {
            ps.sort();
            ps.dedup();
        }
        out.folder_rule_ids.sort();
        out.folder_rule_ids.dedup();
        out.derived_origin_labelled_for.sort();
        out.derived_origin_labelled_for.dedup();
        out
    }
    /// Projects this policy plus per-page `slug` and `is_deleted` into M0's `ChunkPolicyMeta`.
    pub fn to_chunk_policy_meta(&self, slug: PageSlug, is_deleted: bool) -> ChunkPolicyMeta {
        let is_private = self.is_private;
        ChunkPolicyMeta {
            source_id: self.source_id.clone(),
            slug,
            page_readers: self.page_readers.clone(),
            folder_rule_ids: self.folder_rule_ids.clone(),
            owner_only: self.owner_only,
            is_private,
            is_deleted,
            is_safe_chunk: self.is_safe_chunk,
            is_derived: self.is_derived,
            derived_origin_restricted: self.derived_origin_restricted,
            derived_from_other_member_memory: self.derived_from_other_member_memory,
            derived_origin_labelled_for: self.derived_origin_labelled_for.clone(),
        }
    }
    /// Canonical deterministic encoding for `POLICY_SETS`.
    pub fn encode(&self) -> Vec<u8> {
        encode_json_row(&self.canonicalized())
    }
    /// Bounded decode of a `PolicyKey`.
    pub fn decode(bytes: &[u8]) -> Result<Self, StorageError> {
        decode_json_row(bytes, MAX_DECODE_STRING_BYTES)
    }
}

/// Compact uncompressed page metadata row stored in `PAGE_META`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageMetaRow {
    /// Dense slot index inside `PAGE_META` and `PAGE_BODIES`.
    pub dense_slot: u32,
    /// Stable 53-bit page id.
    pub page_id: PageId,
    /// Owning source namespace.
    pub source_id: SourceNamespace,
    /// Normalized page slug.
    pub slug: PageSlug,
    /// Page title.
    pub title: SafeText,
    /// Optional owning member id for member-page isolation checks.
    pub member_owner_id: Option<MemberId>,
    /// Schema-agnostic page type tag.
    pub page_type: SafeText,
    /// Reference into deduplicated `POLICY_SETS`.
    pub acl_ref: AclRef,
    /// Effective UTC microsecond timestamp.
    pub effective_date_us: TimestampUs,
    /// Soft-delete UTC timestamp if soft-deleted.
    pub deleted_at_us: Option<TimestampUs>,
    /// Monotonic page revision.
    pub revision: u64,
    /// Uncompressed UTF-8 body byte length.
    pub body_len: u32,
    /// Number of chunks owned by this page.
    pub chunk_count: u32,
}

macro_rules! json_row_codec {
    ($($ty:ty => $cap:expr),+ $(,)?) => { $(
        impl $ty {
            /// Encodes row to bounded JSON bytes.
            pub fn encode(&self) -> Vec<u8> { encode_json_row(self) }
            /// Bounded decode of row bytes.
            pub fn decode(bytes: &[u8]) -> Result<Self, StorageError> { decode_json_row(bytes, $cap) }
        }
    )+ };
}
json_row_codec!(
    PageMetaRow => MAX_DECODE_STRING_BYTES,
    LinkRow => MAX_DECODE_STRING_BYTES,
    IndexLogEntry => MAX_DECODE_BLOB_BYTES,
    BatchReceipt => MAX_DECODE_STRING_BYTES,
    IndexCoverageRow => MAX_DECODE_STRING_BYTES,
    SourceManifestRow => MAX_DECODE_STRING_BYTES,
    ExtractionLedgerRow => MAX_DECODE_STRING_BYTES,
    FactWithdrawalRow => MAX_DECODE_STRING_BYTES,
    FactPurgeRow => MAX_DECODE_STRING_BYTES,
);

/// Zero-duplication chunk pointer row stored in `CHUNKS` (fixed 18 bytes).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChunkRow {
    /// Owning page `dense_slot`.
    pub dense_slot: u32,
    /// Section identifier inside `PAGE_BODIES`.
    pub section_id: u16,
    /// Inclusive UTF-8 start byte offset.
    pub byte_start: u32,
    /// Exclusive UTF-8 end byte offset.
    pub byte_end: u32,
    /// Token count for BM25 field-length scoring.
    pub doc_len: u32,
}

impl ChunkRow {
    /// Fixed 18-byte encoding (zero text duplication).
    pub fn encode(self) -> [u8; 18] {
        let mut e = Encoder::with_capacity(18);
        e.le(self.dense_slot.to_le_bytes());
        e.le(self.section_id.to_le_bytes());
        e.le(self.byte_start.to_le_bytes());
        e.le(self.byte_end.to_le_bytes());
        e.le(self.doc_len.to_le_bytes());
        e.into_vec().try_into().expect("18B")
    }
    /// Decodes a fixed 18-byte `ChunkRow`.
    pub fn decode(b: &[u8]) -> Result<Self, StorageError> {
        if b.len() != 18 {
            return Err(StorageError::corrupt("corrupt CHUNKS len"));
        }
        let mut d = Decoder::new(b);
        let row = Self {
            dense_slot: d.read_u32()?,
            section_id: d.read_u16()?,
            byte_start: d.read_u32()?,
            byte_end: d.read_u32()?,
            doc_len: d.read_u32()?,
        };
        if row.byte_start > row.byte_end {
            return Err(StorageError::corrupt("CHUNKS byte_start > byte_end"));
        }
        Ok(row)
    }
}

/// Typed link edge stored in `LINKS` and `BACKLINKS`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LinkRow {
    /// Source page slot.
    pub from_slot: u32,
    /// Link relation label.
    pub link_type: SafeText,
    /// Target source namespace.
    pub to_source: SourceNamespace,
    /// Target page slug.
    pub to_slug: PageSlug,
    /// UTC creation microsecond timestamp.
    pub created_at_us: TimestampUs,
}

/// Mutation kind recorded inside `INDEX_LOG` for M2a-2 `rust_bm25`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IndexLogOpKind {
    /// Page upserted or updated.
    UpsertPage,
    /// Page soft-deleted.
    SoftDeletePage,
    /// Page permanently purged.
    PurgePage,
}

/// One page mutation record within a committed `INDEX_LOG` epoch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IndexLogMutation {
    /// Mutation kind.
    pub kind: IndexLogOpKind,
    /// Affected page dense slot.
    pub dense_slot: u32,
    /// External `PageId`.
    pub page_id: PageId,
    /// Owning source namespace.
    pub source_id: SourceNamespace,
    /// Updated `AclRef`.
    pub acl_ref: AclRef,
    /// Active chunk ids after this mutation.
    pub chunk_ids: Vec<ChunkId>,
}

/// Monotonic commit-epoch entry persisted in `INDEX_LOG`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IndexLogEntry {
    /// Monotonic commit epoch.
    pub epoch: u64,
    /// Mutations committed in this epoch.
    pub mutations: Vec<IndexLogMutation>,
}

/// Atomic same-transaction idempotency record stored in `IDEMPOTENCY_KEYS` (fixed 60 bytes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdempotencyRecord {
    /// SHA-256 fingerprint of the canonical batch request.
    pub request_sha256: [u8; 32],
    /// Commit epoch produced by this request.
    pub committed_epoch: u64,
    /// Monotonic eviction sequence number.
    pub seq: u64,
    /// UTC creation timestamp in microseconds.
    pub created_at_us: i64,
    /// Operations applied by this batch.
    pub op_count: u32,
}

impl IdempotencyRecord {
    /// Fixed 60-byte encoding.
    pub fn encode(&self) -> [u8; 60] {
        let mut e = Encoder::with_capacity(60);
        e.raw(&self.request_sha256);
        e.raw(&self.committed_epoch.to_le_bytes());
        e.raw(&self.seq.to_le_bytes());
        e.le(self.created_at_us.to_le_bytes());
        e.le(self.op_count.to_le_bytes());
        e.into_vec().try_into().expect("60B")
    }
    /// Decodes a fixed 60-byte `IdempotencyRecord`.
    pub fn decode(b: &[u8]) -> Result<Self, StorageError> {
        if b.len() != 60 {
            return Err(StorageError::corrupt("corrupt IDEMPOTENCY_KEYS len"));
        }
        let mut d = Decoder::new(b);
        let request_sha256: [u8; 32] = d.read_exact(32)?.try_into().expect("32B");
        Ok(Self {
            request_sha256,
            committed_epoch: d.read_u64()?,
            seq: d.read_u64()?,
            created_at_us: d.read_i64()?,
            op_count: d.read_u32()?,
        })
    }
}

/// Status of one multi-batch ingest receipt (`W34` Axis 1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BatchReceiptStatus {
    /// Batch committed cleanly.
    Committed,
    /// Batch failed and keeps the run incomplete.
    Failed,
}

/// Per-batch receipt persisted in `BATCH_RECEIPTS` (`W34` Axis 1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BatchReceipt {
    /// Source namespace covered by this run.
    pub source_id: SourceNamespace,
    /// Unique ingest run identifier.
    pub run_id: SafeText,
    /// Zero-based batch index within `0..expected_batches`.
    pub batch_index: u32,
    /// Total expected batches (`>= 1`).
    pub expected_batches: u32,
    /// Items processed in this batch.
    pub item_count: u32,
    /// Batch outcome status.
    pub status: BatchReceiptStatus,
    /// UTC timestamp in microseconds.
    pub recorded_at_us: TimestampUs,
}

/// Per-source Axis-1 coverage summary stored in `INDEX_COVERAGE` (`W34`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IndexCoverageRow {
    /// Active or latest ingest run id.
    pub run_id: SafeText,
    /// Total expected batches in `run_id`.
    pub expected_batches: u32,
    /// Unique committed batch indices in `0..expected_batches`.
    pub committed_batches: u32,
    /// Failed batch count in `run_id`.
    pub failed_batches: u32,
    /// `W34`: true ONLY when `failed_batches == 0 && committed_batches == expected_batches > 0`.
    pub checkpoint_complete: bool,
}

/// Per-source originating document manifest stored in `SOURCE_MANIFEST` (Axis 2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceManifestRow {
    /// Source namespace.
    pub source_id: SourceNamespace,
    /// Total originating documents known to exist in the source corpus.
    pub expected_docs: u64,
    /// UTC refresh timestamp.
    pub updated_at_us: TimestampUs,
}

/// Per-document extraction state for Axis 2 (`EXTRACTION_LEDGER`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExtractionStatus {
    /// Document completely extracted and ingested.
    Extracted,
    /// Extraction failed (Axis 2 incomplete).
    Failed,
    /// Extraction pending (Axis 2 incomplete).
    Pending,
    /// Document skipped (Axis 2 incomplete).
    Skipped,
}

/// Per-document extraction ledger row stored in `EXTRACTION_LEDGER` (Axis 2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExtractionLedgerRow {
    /// Owning source namespace.
    pub source_id: SourceNamespace,
    /// Originating document identifier.
    pub doc_id: SafeText,
    /// Extraction state.
    pub status: ExtractionStatus,
    /// UTC timestamp in microseconds.
    pub updated_at_us: TimestampUs,
    /// Optional redacted diagnostic note.
    pub detail: Option<SafeText>,
}

fn sha256_lower_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

/// Computes the exact PostgreSQL `gbrain_fact_fingerprint` v2 SHA-256 hex digest (64 chars).
pub fn fact_fingerprint_v2_hex(claim: &str) -> String {
    sha256_lower_hex(pg_fact_normalize(claim).as_bytes())
}

/// Computes the exact PostgreSQL `gbrain_fact_fingerprint_v1` SHA-256 hex digest (64 chars).
pub fn fact_fingerprint_v1_hex(claim: &str) -> String {
    sha256_lower_hex(pg_fact_normalize_v1(claim).as_bytes())
}

/// Computes the legacy `#12087` 16-hex truncated struck prefix for one-time backfill matching.
pub fn legacy_withdrawn_prefix_16(claim: &str) -> String {
    let full = sha256_lower_hex(legacy_claim_fingerprint_v0(claim).as_bytes());
    full[..16].to_owned()
}

/// Builds a visibility-free fact ledger key with disjoint control-byte scope tags
/// (`0x01` wildcard `None` vs `0x02` page-scoped `Some(slug)`), preventing `PageSlug("*")` forgery.
pub fn make_fact_ledger_key(source_id: &str, subject: Option<&str>, hash_key: &str) -> Vec<u8> {
    let subj_len = subject.map_or(0, str::len);
    let mut out = Vec::with_capacity(source_id.len() + subj_len + hash_key.len() + 3);
    out.extend_from_slice(source_id.as_bytes());
    out.push(0);
    match subject {
        None => out.push(1),
        Some(subj) => {
            out.push(2);
            out.extend_from_slice(subj.as_bytes());
        }
    }
    out.push(0);
    out.extend_from_slice(hash_key.as_bytes());
    out
}

/// Persistent withdrawal fence row stored in `FACT_WITHDRAWALS` (hashes only; zero claim text).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FactWithdrawalRow {
    /// Owning source namespace.
    pub source_id: SourceNamespace,
    /// Entity slug when scoped, or `None` for source-wide `"*"` reach.
    pub subject: Option<PageSlug>,
    /// Prefixed hash digest (`v2:<64-hex>`, `v1:<64-hex>`, or `l16:<16-hex>`).
    pub fact_hash: String,
    /// UTC withdrawal microsecond timestamp.
    pub withdrawn_at_us: TimestampUs,
    /// Short reason tag (never claim text).
    pub reason: SafeText,
}

/// Persistent purge tombstone row stored in `FACT_PURGES` (hashes only; zero claim text).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FactPurgeRow {
    /// Owning source namespace.
    pub source_id: SourceNamespace,
    /// Entity slug when scoped, or `None` for source-wide `"*"` reach.
    pub subject: Option<PageSlug>,
    /// Prefixed hash digest (`v2:<64-hex>`, `v1:<64-hex>`, or `l16:<16-hex>`).
    pub fact_hash: String,
    /// UTC purge microsecond timestamp.
    pub purged_at_us: TimestampUs,
}

/// Whether a claim matched `FACT_WITHDRAWALS` or `FACT_PURGES`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FactBlockKind {
    /// Claim was explicitly withdrawn (`fact_withdrawn`).
    Withdrawn,
    /// Claim was permanently purged (`fact_purged`).
    Purged,
}

/// Remote-safe blocked-claim descriptor (zero claim text leaked).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FactBlockMatch {
    /// Whether withdrawal or purge blocked the claim.
    pub kind: FactBlockKind,
    /// 16-char lowercase hex prefix of the claim's v2 fingerprint.
    pub fingerprint_prefix: String,
}
