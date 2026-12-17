//! Public request and response types for the `gbrain-next` facade crate.

use gbrain_next_domain::{
    AbiInfo, DoctorCheck, PageId, PageSlug, RequestId, SourceNamespace, TimestampUs,
};
use gbrain_next_index::IndexStats;
use gbrain_next_storage::{
    DurabilityMode, LinkRow, LinkWriteInput, OpenMode, PageMetaRow, PolicyKey,
};
use serde::{Deserialize, Serialize};

/// Input payload for upserting a page (`put_page`).
#[derive(Debug, Clone)]
pub struct PutPageRequest {
    /// Source namespace.
    pub source: SourceNamespace,
    /// Page slug.
    pub slug: PageSlug,
    /// Page type tag.
    pub page_type: String,
    /// Display title.
    pub title: String,
    /// Markdown body.
    pub body: String,
    /// Explicit policy key (defaults to public workspace policy).
    pub policy_key: Option<PolicyKey>,
    /// Explicit aliases.
    pub aliases: Vec<String>,
    /// Explicit outbound links.
    pub extra_links: Vec<LinkWriteInput>,
    /// Explicit idempotency `request_id`.
    pub request_id: Option<RequestId>,
    /// Explicit effective timestamp (UTC us).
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
    /// Committed `request_id`.
    pub request_id: String,
    /// Storage page id.
    pub page_id: PageId,
    /// Source namespace.
    pub source: String,
    /// Page slug.
    pub slug: String,
    /// Committed epoch.
    pub epoch: u64,
    /// True iff replayed from an identical `request_id`.
    pub idempotent_replay: bool,
    /// True iff full-sync durable.
    pub durable: bool,
    /// Indexed chunk count.
    pub chunk_count: u32,
    /// Outbound link count.
    pub link_count: u32,
    /// True iff automatic compaction ran.
    pub auto_compacted: bool,
}

/// Hydrated page document returned by `get_page`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageDocument {
    /// Page metadata row.
    pub meta: PageMetaRow,
    /// Markdown body.
    pub body: String,
    /// Visible outbound links.
    pub links: Vec<LinkRow>,
    /// Aliases bound to this page.
    pub aliases: Vec<String>,
}

/// Bounded slice of a page (`#line=A-B` or `section_id`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageSlice {
    /// Page metadata row.
    pub meta: PageMetaRow,
    /// 1-based inclusive line range.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_range: Option<(usize, usize)>,
    /// Total lines in body.
    pub total_lines: usize,
    /// Hydrated section id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section_id: Option<u16>,
    /// Sliced UTF-8 content.
    pub content: String,
    /// True iff shorter than full body.
    pub truncated: bool,
}

/// Deletion mode passed to `delete_page`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeleteMode {
    /// Reversible soft-delete tombstone.
    Soft,
    /// Irreversible purge (requires `confirm_purge == true`).
    Purge {
        /// Explicit caller confirmation flag.
        confirm_purge: bool,
    },
}

/// Receipt returned by `delete_page`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeleteReceipt {
    /// Committed `request_id`.
    pub request_id: String,
    /// Storage page id.
    pub page_id: PageId,
    /// Source namespace.
    pub source: String,
    /// Page slug.
    pub slug: String,
    /// True iff purged.
    pub purged: bool,
    /// Committed epoch.
    pub epoch: u64,
    /// True iff replayed.
    pub idempotent_replay: bool,
    /// True iff durable.
    pub durable: bool,
}

/// Inbound backlink entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BacklinkEntry {
    /// Referencing page metadata.
    pub from: PageMetaRow,
    /// Outbound link row.
    pub link: LinkRow,
}

/// One resolved alias target row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AliasMatch {
    /// Storage page id.
    pub page_id: PageId,
    /// Source namespace.
    pub source: String,
    /// Page slug.
    pub slug: String,
    /// Page title.
    pub title: String,
    /// Raw alias string.
    pub raw_alias: String,
}

/// Unicode-normalized alias resolution result (`W186`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedAlias {
    /// Raw input alias.
    pub raw_alias: String,
    /// Normalized alias key.
    pub normalized_alias: String,
    /// Matching visible pages.
    pub matches: Vec<AliasMatch>,
    /// True iff two or more pages share this alias.
    pub collision: bool,
}

/// Durable idempotency receipt returned by `write_request`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteRequestReceipt {
    /// Queried `request_id`.
    pub request_id: String,
    /// `"committed"` or `"not_found"`.
    pub status: String,
    /// Committed epoch.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub epoch: Option<u64>,
    /// Canonical payload SHA-256 hex.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload_sha256: Option<String>,
    /// Commit timestamp (UTC us).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub committed_at_us: Option<TimestampUs>,
}

/// Summary returned by `export_dir`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExportReport {
    /// Live pages exported.
    pub pages_exported: u64,
    /// UTF-8 bytes written.
    pub bytes_written: u64,
}

/// Diagnostic report returned by `doctor`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrainDoctorReport {
    /// Overall health flag.
    pub ok: bool,
    /// Open mode.
    pub mode: OpenMode,
    /// Durability mode.
    pub durability_mode: DurabilityMode,
    /// True iff full-sync durable.
    pub durable: bool,
    /// Current committed epoch.
    pub epoch: u64,
    /// Total `PAGE_META` rows.
    pub page_count: u64,
    /// Total `CHUNKS` rows.
    pub chunk_count: u64,
    /// True iff handle poisoned.
    pub poisoned: bool,
    /// ABI and schema fingerprint metadata.
    pub abi: AbiInfo,
    /// Lexical index stats.
    pub index: IndexStats,
    /// Structured diagnostic checks.
    pub checks: Vec<DoctorCheck>,
}

/// Receipt returned by `remember`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RememberReceipt {
    /// Committed `request_id`.
    pub request_id: String,
    /// Entity page id.
    pub page_id: PageId,
    /// Entity slug.
    pub entity_slug: String,
    /// Canonical claim fingerprint.
    pub claim_fingerprint: String,
    /// Fact kind stored.
    pub kind: String,
    /// True iff already active.
    pub already_present: bool,
    /// Committed epoch.
    pub epoch: u64,
}

/// Receipt returned by `forget`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForgetReceipt {
    /// Committed `request_id`.
    pub request_id: String,
    /// Entity slug.
    pub entity_slug: String,
    /// Active rows withdrawn.
    pub withdrawn_count: u32,
    /// Committed epoch.
    pub epoch: u64,
    /// Explicit non-erasure note.
    pub erasure_note: String,
}
