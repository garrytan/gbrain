//! Public request and response types for the `gbrain-next` facade crate.

use gbrain_next_domain::{
    AbiInfo, DoctorCheck, PageId, PageSlug, RequestId, SourceNamespace, TimestampUs,
};
use gbrain_next_index::{IndexStats, IndexStatusSnapshot};
use gbrain_next_storage::{
    DurabilityMode, LinkRow, LinkWriteInput, OpenMode, PageMetaRow, PolicyKey,
};
use serde::{Deserialize, Serialize};

/// Input payload for upserting a page (`put_page`).
#[derive(Debug, Clone)]
pub struct PutPageRequest {
    /// `source`.
    pub source: SourceNamespace,
    /// `slug`.
    pub slug: PageSlug,
    /// `page_type`.
    pub page_type: String,
    /// `title`.
    pub title: String,
    /// `body`.
    pub body: String,
    /// `policy_key`.
    pub policy_key: Option<PolicyKey>,
    /// Additively marks the page private without discarding existing ACL restrictions.
    pub mark_private: bool,
    /// Preserves authoritative `policy_key`, `title`, `page_type`, and `aliases` without letting body frontmatter mutate them (local-only).
    pub ignore_body_frontmatter: bool,
    /// `member_owner_id`.
    pub member_owner_id: Option<String>,
    /// `aliases`.
    pub aliases: Vec<String>,
    /// `extra_links`.
    pub extra_links: Vec<LinkWriteInput>,
    /// `request_id`.
    pub request_id: Option<RequestId>,
    /// `updated_at_us`.
    pub updated_at_us: Option<TimestampUs>,
}

impl PutPageRequest {
    /// Creates a minimal `PutPageRequest` with public-world policy.
    pub fn new(
        source: SourceNamespace,
        slug: PageSlug,
        title: impl Into<String>,
        body: impl Into<String>,
    ) -> Self {
        Self {
            source,
            slug,
            page_type: "note".into(),
            title: title.into(),
            body: body.into(),
            policy_key: None,
            mark_private: false,
            ignore_body_frontmatter: false,
            member_owner_id: None,
            aliases: Vec::new(),
            extra_links: Vec::new(),
            request_id: None,
            updated_at_us: None,
        }
    }
}

/// Receipt returned by `put_page`, `edit_page`, `add_link`, `remove_link`, and `add_alias`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PutPageReceipt {
    /// `request_id`.
    pub request_id: String,
    /// `page_id`.
    pub page_id: PageId,
    /// `source`.
    pub source: String,
    /// `slug`.
    pub slug: String,
    /// `epoch`.
    pub epoch: u64,
    /// `idempotent_replay`.
    pub idempotent_replay: bool,
    /// `durable`.
    pub durable: bool,
    /// `chunk_count`.
    pub chunk_count: u32,
    /// `link_count`.
    pub link_count: u32,
    /// `auto_compacted`.
    pub auto_compacted: bool,
}

/// Hydrated page document returned by `get_page`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageDocument {
    /// `meta`.
    pub meta: PageMetaRow,
    /// `body`.
    pub body: String,
    /// `links`.
    pub links: Vec<LinkRow>,
    /// `aliases`.
    pub aliases: Vec<String>,
}

/// Bounded slice of a page (`#line=A-B` or `section_id`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageSlice {
    /// `meta`.
    pub meta: PageMetaRow,
    /// `line_range`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_range: Option<(usize, usize)>,
    /// `total_lines`.
    pub total_lines: usize,
    /// `section_id`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section_id: Option<u16>,
    /// `content`.
    pub content: String,
    /// `truncated`.
    pub truncated: bool,
}

/// Deletion mode passed to `delete_page`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeleteMode {
    /// `Soft`.
    Soft,
    /// Irreversible purge.
    Purge {
        /// Explicit confirmation.
        confirm_purge: bool,
    },
}

/// Receipt returned by `delete_page`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeleteReceipt {
    /// `request_id`.
    pub request_id: String,
    /// `page_id`.
    pub page_id: PageId,
    /// `source`.
    pub source: String,
    /// `slug`.
    pub slug: String,
    /// `purged`.
    pub purged: bool,
    /// `epoch`.
    pub epoch: u64,
    /// `idempotent_replay`.
    pub idempotent_replay: bool,
    /// `durable`.
    pub durable: bool,
}

/// Inbound backlink entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BacklinkEntry {
    /// `from`.
    pub from: PageMetaRow,
    /// `link`.
    pub link: LinkRow,
}

/// One resolved alias target row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AliasMatch {
    /// `page_id`.
    pub page_id: PageId,
    /// `source`.
    pub source: String,
    /// `slug`.
    pub slug: String,
    /// `title`.
    pub title: String,
    /// `raw_alias`.
    pub raw_alias: String,
}

/// Unicode-normalized alias resolution result (`W186`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedAlias {
    /// `raw_alias`.
    pub raw_alias: String,
    /// `normalized_alias`.
    pub normalized_alias: String,
    /// `matches`.
    pub matches: Vec<AliasMatch>,
    /// `collision`.
    pub collision: bool,
}

/// Durable idempotency receipt returned by `write_request`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteRequestReceipt {
    /// `request_id`.
    pub request_id: String,
    /// `status`.
    pub status: String,
    /// `epoch`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub epoch: Option<u64>,
    /// `payload_sha256`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload_sha256: Option<String>,
    /// `committed_at_us`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub committed_at_us: Option<TimestampUs>,
}

/// Summary returned by `export_dir`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExportReport {
    /// `pages_exported`.
    pub pages_exported: u64,
    /// `bytes_written`.
    pub bytes_written: u64,
}

/// Receipt returned by explicit `Brain::close`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CloseReceipt {
    /// True iff background compaction workers drained cleanly before closing.
    pub drained: bool,
    /// Number of abandoned in-flight merges, if any.
    pub abandoned_merges: u64,
}

/// Diagnostic report returned by `doctor`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrainDoctorReport {
    /// `ok`.
    pub ok: bool,
    /// True whenever index health is degraded (including background compaction failure #1).
    #[serde(default)]
    pub degraded: bool,
    /// `mode`.
    pub mode: OpenMode,
    /// `durability_mode`.
    pub durability_mode: DurabilityMode,
    /// `durable`.
    pub durable: bool,
    /// `epoch`.
    pub epoch: u64,
    /// `page_count`.
    pub page_count: u64,
    /// `chunk_count`.
    pub chunk_count: u64,
    /// `poisoned`.
    pub poisoned: bool,
    /// `abi`.
    pub abi: AbiInfo,
    /// `index`.
    pub index: IndexStats,
    /// Strictly local `.gbrain-index-status.json` telemetry snapshot when present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index_status: Option<IndexStatusSnapshot>,
    /// `checks`.
    pub checks: Vec<DoctorCheck>,
}

/// Receipt returned by `remember`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RememberReceipt {
    /// `request_id`.
    pub request_id: String,
    /// `page_id`.
    pub page_id: PageId,
    /// `entity_slug`.
    pub entity_slug: String,
    /// `claim_fingerprint`.
    pub claim_fingerprint: String,
    /// `kind`.
    pub kind: String,
    /// `already_present`.
    pub already_present: bool,
    /// `epoch`.
    pub epoch: u64,
}

/// Receipt returned by `forget`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForgetReceipt {
    /// `request_id`.
    pub request_id: String,
    /// `entity_slug`.
    pub entity_slug: String,
    /// `withdrawn_count`.
    pub withdrawn_count: u32,
    /// `epoch`.
    pub epoch: u64,
    /// `erasure_note`.
    pub erasure_note: String,
}
