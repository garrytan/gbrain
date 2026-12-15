//! Pages: the `pages` table of the PGLite engine as records keyed `(source_id, slug)`.
//!
//! A page record holds its tags inline. `knowledge_revision` is a UUID that changes when a
//! canonical field changes (type, kind, title, body, timeline, frontmatter, deletion, tags), the
//! way PGLite's `pages_knowledge_revision` trigger does. Dates are stored as microseconds and
//! cross the binding as ISO strings.
//!
//! `list_pages` and `resolve_slugs` scan every page: there are no secondary indexes yet.

use crate::chunks::{
    ChunkInput, SAFE_FENCE_CHUNKER_VERSION, auto_chunks, clear_chunks, replace_chunks,
};
use crate::env::{Env, iso, parse_iso};
use crate::error::{
    CONSTRAINT_VIOLATION, EMPTY_OVERWRITE, INVALID_ARGUMENT, INVALID_SLUG, ORIGIN_CLAIMED,
    PAGE_AMBIGUOUS, PAGE_NOT_FOUND, REVISION_CONFLICT, REVISION_REQUIRED, Result, StoreError,
};
use crate::facts::{PrivacyPolicy, page_hidden};
use crate::generations::needs_rederive::page_marked;
use crate::keyword::{TRGM_SIMILARITY_THRESHOLD, sql_ilike, trgm_similarity};
use crate::kv::{KvRead, KvWrite, scan_prefix};
use crate::sources::{DEFAULT_SOURCE, all_sources, require_source};
use crate::write_receipt::{ActorColumns, RevisionReceipt, VersionReceipt};
use crate::{Store, get_json, keys, put_json};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

/// Frontmatter keys left out of the content hash (`HASH_EPHEMERAL_FRONTMATTER_KEYS`).
const HASH_EPHEMERAL_KEYS: &[&str] = &[
    "captured_at",
    "ingested_at",
    "quarantine",
    "content_flag",
    "embed_skip",
    "atoms_scan_hash",
    "trust_tier",
];

pub(crate) const NEXT_PAGE_ID: &str = "next_page_id";
pub(crate) const NEXT_VERSION_ID: &str = "next_version_id";

/// A text column of `pages` that PGLite lets be NULL: `compiled_truth` and `timeline` (migration v248).
///
/// Contract (shared item 12, nullable page fields):
/// - NULL means the page is a segmented shell: its body lives in segment texts, not in the row. PGLite's
///   `pages_body_storage_chk` makes both body columns NULL exactly when `body_storage = 'segmented'`, and an inline page
///   always holds a string (`''` for an empty body).
/// - Stored as JSON `null` or a string. A record written before this type existed holds a string and reads as one, so
///   FORMAT_VERSION 1 is unchanged.
/// - As `&str` (through `Deref`) a NULL column reads as `""`, the way PGLite's `rowToStalePage` and chunk paths read
///   it: an inline reader such as `auto_chunks` makes no chunks from a shell. Use `is_null` or `as_deref` where NULL
///   and empty differ.
/// - Equality compares the stored value: NULL is not equal to `""`, so a writer that moves a page between segmented
///   and inline sees a change. `putPage` never does: it refuses a shell (`assert_body_inline`, shared item 11).
/// - `to_page` and the version JSON emit NULL as `null`; the TS codec (`store-codec.ts`) turns it back into PGLite's
///   segmented page shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub(crate) struct PageText(Option<String>);

// The page_body family is the first writer and reader of a NULL column; until it lands only the tests call these.
impl PageText {
    /// The NULL column of a segmented shell page.
    pub(crate) fn null() -> Self {
        Self(None)
    }

    /// True for the NULL column of a segmented shell page.
    pub(crate) fn is_null(&self) -> bool {
        self.0.is_none()
    }

    /// The stored text, or `None` for NULL.
    pub(crate) fn as_deref(&self) -> Option<&str> {
        self.0.as_deref()
    }
}

impl std::ops::Deref for PageText {
    type Target = str;

    fn deref(&self) -> &str {
        self.0.as_deref().unwrap_or("")
    }
}

impl From<String> for PageText {
    fn from(text: String) -> Self {
        Self(Some(text))
    }
}

impl From<&str> for PageText {
    fn from(text: &str) -> Self {
        Self(Some(text.to_owned()))
    }
}

impl PartialEq<str> for PageText {
    fn eq(&self, other: &str) -> bool {
        self.0.as_deref() == Some(other)
    }
}

impl PartialEq<&str> for PageText {
    fn eq(&self, other: &&str) -> bool {
        self.0.as_deref() == Some(*other)
    }
}

impl PartialEq<String> for PageText {
    fn eq(&self, other: &String) -> bool {
        self.0.as_deref() == Some(other.as_str())
    }
}

/// What is stored for a page.
///
/// Nullable columns (shared item 12): `compiled_truth` and `timeline` are [`PageText`], NULL exactly on a segmented
/// shell page. `content_hash` is `None` on a segmented shell page until its body is published, as PGLite's
/// `createSegmentedPageShell` leaves it; `put_page` always sets it. `chunker_version` is `None` only on a record written
/// before the store recorded one (the safe-chunks fence reads that as unsafe, as SQL reads NULL): `put_page` writes
/// PGLite's value ([`body_write_chunker_version`]), and chunk writes stamp it (4 on a certified seal, -1 when they
/// change chunks). It is not part of `to_page` (PGLite's `rowToPage` leaves it out). Each new field reads as NULL from a
/// record written before it existed.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct PageRecord {
    pub id: u64,
    pub source_id: String,
    pub slug: String,
    #[serde(rename = "type")]
    pub page_type: String,
    pub page_kind: String,
    pub title: String,
    pub compiled_truth: PageText,
    pub timeline: PageText,
    /// Keys in jsonb order once read; Postgres's digits when f64 changed them (`jsonb_exact`).
    pub frontmatter: crate::jsonb_exact::Exact<Map<String, Value>>,
    #[serde(default)]
    pub content_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunker_version: Option<i16>,
    #[serde(default)]
    pub source_path: Option<String>,
    pub knowledge_revision: String,
    #[serde(default)]
    pub text_projection_revision: Option<String>,
    pub created_at_us: i64,
    pub updated_at_us: i64,
    #[serde(default)]
    pub deleted_at_us: Option<i64>,
    #[serde(default)]
    pub effective_date_us: Option<i64>,
    #[serde(default)]
    pub effective_date_source: Option<String>,
    #[serde(default)]
    pub import_filename: Option<String>,
    #[serde(default)]
    pub source_kind: Option<String>,
    #[serde(default)]
    pub source_uri: Option<String>,
    /// Why the page is database-only (`pages.database_only_reason`): `detached`, `origin_twin`, .. `None` is NULL,
    /// and what a record written before the store kept the column reads as. Not part of `to_page`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_only_reason: Option<String>,
    #[serde(default)]
    pub ingested_via: Option<String>,
    #[serde(default)]
    pub ingested_at_us: Option<i64>,
    #[serde(default)]
    pub tags: Vec<String>,
    /// Who claimed each tag (`tags.tag_source` of PGLite): `added` for an explicit add,
    /// `frontmatter` for an import-owned tag. A tag with no entry is a legacy unclaimed row.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub tag_sources: BTreeMap<String, String>,
    /// The page's trust tier (`pages.trust_tier`). `None` is `unknown`, the column default, and
    /// what a record written before the store stamped pages reads as. [`write_page`] sets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trust_tier: Option<String>,
    /// The write origin JSON of the write that stamped the tier (`pages.write_origin`). `None` is
    /// NULL. [`write_page`] sets it.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::jsonb::plain::de_opt_value"
    )]
    pub write_origin: Option<Value>,
    /// When the page last lost version history (`pages.version_history_gap_at`): a version prune
    /// (`version_prune`) or `createVersion` with `historyGap`. `None` is NULL. Not part of `to_page`.

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_history_gap_at_us: Option<i64>,
    /// The actor that wrote the live revision (`pages.revision_*`). Absent in a record stored
    /// before it, and omitted while every column is null. [`write_page`] stamps it.
    #[serde(default, skip_serializing_if = "ActorColumns::is_empty")]
    pub revision_receipt: RevisionReceipt,
}

/// The revision actor (`pages.revision_*`) of one committed request, all three columns set, as
/// `fillProvenAttribution` stamps it on a page or a version that has none yet.
pub(crate) fn proven_revision_actor(
    request_id: String,
    principal_kind: String,
    principal_id: String,
) -> RevisionReceipt {
    RevisionReceipt {
        request_id: Some(request_id),
        principal_kind: Some(principal_kind),
        principal_id: Some(principal_id),
    }
}

/// The `database_only_reason` markers a `putPage` that names a file clears (PGLite `putPage`'s `CASE`).
fn clears_database_only(reason: Option<&str>) -> bool {
    matches!(
        reason,
        Some("detached" | "origin_twin" | "mirror_read_only")
    )
}

fn opt_iso(us: Option<i64>) -> Value {
    us.map_or(Value::Null, |v| Value::String(iso(v)))
}

impl PageRecord {
    /// The `Page` of `src/core/types.ts`, dates as ISO strings.
    pub(crate) fn to_page(&self) -> Value {
        json!({
            "id": self.id,
            "slug": self.slug,
            "source_id": self.source_id,
            "type": self.page_type,
            "page_kind": self.page_kind,
            "title": self.title,
            "compiled_truth": self.compiled_truth,
            "timeline": self.timeline,
            "frontmatter": crate::jsonb::order_map((*self.frontmatter).clone()),
            "content_hash": self.content_hash,
            "source_path": self.source_path,
            "knowledge_revision": self.knowledge_revision,
            "text_projection_revision": self.text_projection_revision,
            "created_at": iso(self.created_at_us),
            "updated_at": iso(self.updated_at_us),
            "updated_at_iso": iso(self.updated_at_us),
            "deleted_at": opt_iso(self.deleted_at_us),
            "effective_date": opt_iso(self.effective_date_us),
            "effective_date_source": self.effective_date_source,
            "import_filename": self.import_filename,
            "source_kind": self.source_kind,
            "source_uri": self.source_uri,
            "ingested_via": self.ingested_via,
            "ingested_at": opt_iso(self.ingested_at_us),
        })
    }

    /// `to_page` plus the columns families add (`page_columns::add_page_columns`): the page
    /// `getPage`, `readPageSnapshot` and `listPages` return.
    pub(crate) fn to_page_with_columns(&self, read: &dyn KvRead) -> Result<Value> {
        let mut page = self.to_page();
        crate::page_columns::add_page_columns(read, self, &mut page)?;
        Ok(page)
    }
}

/// `PageInput` of `src/core/types.ts`. Dates are ISO strings. `tags` is read only for the content
/// hash: tags are stored by `add_tag` and `remove_tag`, as in PGLite.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct PageInput {
    #[serde(rename = "type")]
    pub page_type: String,
    pub title: String,
    pub compiled_truth: String,
    pub timeline: Option<String>,
    /// Plain keys (`$serde_json::private::RawValue` is data), in the caller's order.
    #[serde(deserialize_with = "crate::jsonb::plain::de_opt_object")]
    pub frontmatter: Option<Map<String, Value>>,
    pub tags: Option<Vec<String>>,
    pub content_hash: Option<String>,
    pub page_kind: Option<String>,
    pub effective_date: Option<String>,
    pub effective_date_source: Option<String>,
    pub import_filename: Option<String>,
    pub source_path: Option<String>,
    pub source_kind: Option<String>,
    pub source_uri: Option<String>,
    pub ingested_via: Option<String>,
    /// Read only for a new page, as in PGLite: `putPage` stores `LEAST(chunker_version ?? 0, fence - 1)`.
    pub chunker_version: Option<f64>,
}

pub(crate) fn double_option<'de, D, T>(d: D) -> std::result::Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(d).map(Some)
}

/// `PageWriteOptions`. `expected_revision` has three states: absent (`None`), `null`
/// (`Some(None)`, the page must not exist) or a revision (`Some(Some(uuid))`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PutPageOptions {
    pub source_id: Option<String>,
    pub allow_empty_overwrite: bool,
    #[serde(deserialize_with = "double_option")]
    pub expected_revision: Option<Option<String>>,
    pub force: Option<bool>,
    /// Chunks installed with the page, in the same transaction. When absent the page's body is
    /// split by the built-in chunker whenever its chunks are not current.
    pub chunks: Option<Vec<ChunkInput>>,
    /// `false` installs no chunks and seals nothing: the page is written alone, as PGLite's
    /// `putPage` writes it, and whatever chunks it had stay (unread until they are sealed again).
    /// Default true. `chunks` has no effect when this is false.
    pub index: Option<bool>,
    /// The contextual retrieval stamp written with the page, as PGLite's `putPage` writes
    /// `contextual_retrieval_mode` and `corpus_generation` in its upsert. A `none` mode writes
    /// nothing, and neither does an absent stamp: the stored state stays.
    pub contextual_retrieval: Option<crate::aliases::ContextualRetrievalStamp>,
}

/// Which pages a read may see. Mirrors `PageSnapshotOptions`: `source_ids` wins when it is not
/// empty. `exclude_private` is the page policy of `excludePrivate` (`facts/privacy.rs`
/// `page_hidden`); `read_page_snapshot` and `resolve_slugs` read it, and a hidden page reads as
/// missing. The other five fields are read by `read_page_snapshot` only:
/// - `resolve_alias`: a slug with no readable page follows the slug aliases of each source in
///   scope to their canonical page; an exact page always outranks an alias.
/// - `require_unambiguous`: more than one readable candidate (exact or alias) is
///   `page_ambiguous`.
/// - `require_live_source`: the page's source must exist and not be archived.
/// - `preserve_exact_identity`: an alias of a source that has a page at the slug itself, in any
///   deleted state, is not followed.
/// - `exact_slug`: the slug is read as sent, not lowercased, so a page a seed stored under a
///   spelling with capitals is found by that spelling only, as PGLite's `WHERE slug=$1` finds it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ReadScope {
    pub source_id: Option<String>,
    pub source_ids: Option<Vec<String>>,
    pub include_deleted: bool,
    pub exclude_private: Option<PrivacyPolicy>,
    pub resolve_alias: bool,
    pub require_unambiguous: bool,
    pub require_live_source: bool,
    pub preserve_exact_identity: bool,
    pub exact_slug: bool,
}

/// Options of `deletePage`: the source, and `ifUnchanged`, the revision (or content hash) the page must still hold.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DeletePageOptions {
    pub source_id: Option<String>,
    pub if_unchanged: Option<UnchangedGuard>,
}

/// The state a guarded delete expects: `revision` (null for none) and `contentHash`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UnchangedGuard {
    pub revision: Option<String>,
    pub content_hash: Option<String>,
}

/// Options of `getTags`: the scope, `liveOnly` (a soft-deleted page has no tags) and the page
/// policy `excludePrivate` names (a page it hides has no tags), as `engine-sql/tags.ts` reads them.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TagsQuery {
    pub source_id: Option<String>,
    pub source_ids: Option<Vec<String>>,
    pub live_only: bool,
    pub exclude_private: Option<crate::facts::PrivacyPolicy>,
}

/// Options of `addTag` and `addPageTagsById`: the page's source and who claims the tags.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TagOptions {
    pub source_id: Option<String>,
    pub tag_source: Option<String>,
}

impl TagOptions {
    /// Whether the tags are claimed for the import (`tagSource: 'frontmatter'`); any other named
    /// claim is refused, as the TypeScript type allows no other.
    pub fn frontmatter(&self) -> Result<bool> {
        match self.tag_source.as_deref() {
            None => Ok(false),
            Some(TAG_FRONTMATTER) => Ok(true),
            Some(other) => Err(StoreError::invalid(format!(
                "tagSource must be 'frontmatter' when it is set, not {other:?}"
            ))),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UpdatedKeyset {
    pub updated_at: String,
    pub slug: String,
}

/// `PageFilters`. `sort` is `updated_desc` (default), `updated_asc`, `created_desc` or `slug`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct PageFilters {
    #[serde(rename = "type")]
    pub page_type: Option<String>,
    pub tag: Option<String>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
    pub updated_after: Option<String>,
    #[serde(rename = "updatedAfterKeyset")]
    pub updated_after_keyset: Option<UpdatedKeyset>,
    #[serde(rename = "slugPrefix")]
    pub slug_prefix: Option<String>,
    #[serde(rename = "excludeSlugPrefixes")]
    pub exclude_slug_prefixes: Option<Vec<String>>,
    #[serde(rename = "slugAfter")]
    pub slug_after: Option<String>,
    #[serde(rename = "includeDeleted")]
    pub include_deleted: bool,
    pub sort: Option<String>,
    #[serde(rename = "sourceId")]
    pub source_id: Option<String>,
    #[serde(rename = "sourceIds")]
    pub source_ids: Option<Vec<String>>,
    /// The page policy of `excludePrivate`: a hidden page is not listed (before the limit).
    #[serde(rename = "excludePrivate")]
    pub exclude_private: Option<PrivacyPolicy>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct VersionsOptions {
    pub source_id: Option<String>,
    pub source_ids: Option<Vec<String>>,
    pub limit: Option<usize>,
    /// `false` leaves `compiled_truth` and `timeline` out. Default true.
    pub include_body: Option<bool>,
    /// `excludePrivate`: the caller's page policy. A live page it hides lists no snapshot, and a
    /// snapshot it hides (`facts::caller_version_hidden`) is left out before `limit`.
    pub exclude_private: Option<PrivacyPolicy>,
}

/// A page key given to `lock_page_keys`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PageKey {
    pub source_id: String,
    pub slug: String,
}

/// A page snapshot version, as stored. The body columns and `content_hash` copy the page's, NULL included (PGLite's
/// `page_versions` columns are nullable since v248); a version written before that reads unchanged.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct VersionRecord {
    pub id: u64,
    pub page_id: u64,
    pub compiled_truth: PageText,
    pub timeline: PageText,
    pub title: String,
    #[serde(rename = "type")]
    pub page_type: String,
    pub tags: Vec<String>,
    /// Keys in jsonb order once read; Postgres's digits when f64 changed them (`jsonb_exact`).
    pub frontmatter: crate::jsonb_exact::Exact<Map<String, Value>>,
    pub source_path: Option<String>,
    #[serde(default)]
    pub content_hash: Option<String>,
    pub knowledge_revision: String,
    pub is_deleted: bool,
    pub snapshot_at_us: i64,
    /// `segmented` on the snapshot of a segmented page (`insertSegmentedVersion`), which references
    /// the page's live body generation instead of copying the body; absent on an inline snapshot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_storage: Option<String>,
    /// The body generation a segmented snapshot references: a root of the segment sweep.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_generation: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_bytes: Option<i64>,
    /// The page's trust tier when the snapshot was taken (`snapshot_version_trust`); none is
    /// `unknown`. Only `createVersion` returns it: `getVersions` reads no trust columns.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trust_tier: Option<String>,
    /// The page's write origin when the snapshot was taken.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::jsonb::plain::de_opt_value"
    )]
    pub write_origin: Option<Value>,
    /// The reason given for the write that replaced the snapshot (`page_versions.change_reason`),
    /// set by `stamp_version_change_reason`; none when no reason was given.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_reason: Option<String>,
    /// `page_versions.successor_pruned`: a prune deleted the version that came next, so a remote
    /// reader is never shown this version's reason (`version_prune::mark_pruned_history`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub successor_pruned: bool,

    /// Who wrote the snapshotted revision and who archived it (`page_versions.write_*`,
    /// `archived_*`). Absent in a record stored before it. [`snapshot_in`] stamps it.
    #[serde(default, skip_serializing_if = "VersionReceipt::is_empty")]
    pub receipt: VersionReceipt,
}

impl VersionRecord {
    /// The row `createVersion` returns: the listed columns, body included, and the snapshot's
    /// trust tier and write origin, which PGLite's `RETURNING *` carries.
    fn to_created_json(&self) -> Value {
        let mut v = self.to_json(true);
        v["trust_tier"] =
            json!(crate::trust::TrustTier::stored(self.trust_tier.as_deref()).as_str());
        v["write_origin"] = json!(self.write_origin.clone().map(crate::jsonb::order));

        v["change_reason"] = json!(self.change_reason);
        v
    }

    fn to_json(&self, include_body: bool) -> Value {
        let mut v = json!({
            "id": self.id,
            "page_id": self.page_id,
            "title": self.title,
            "type": self.page_type,
            "tags": self.tags,
            "frontmatter": crate::jsonb::order_map((*self.frontmatter).clone()),
            "source_path": self.source_path,
            "content_hash": self.content_hash,
            "knowledge_revision": self.knowledge_revision,
            "is_deleted": self.is_deleted,
            "snapshot_at": iso(self.snapshot_at_us),
        });
        if include_body {
            v["compiled_truth"] = json!(self.compiled_truth);
            v["timeline"] = json!(self.timeline);
        }
        // PGLite's getVersions adds the segmented columns on a segmented snapshot only.
        if let Some(storage) = &self.body_storage {
            v["body_storage"] = json!(storage);
            v["body_generation"] = json!(self.body_generation);
            v["body_bytes"] = json!(self.body_bytes);
        }
        v
    }
}

/// `validateSlug` (`src/core/utils.ts`): returns the slug in its normal form, lower-cased and then composed to Unicode NFC.
pub fn validate_slug(slug: &str) -> Result<String> {
    let bad = |why: &str| {
        Err(StoreError::new(
            INVALID_SLUG,
            format!("Invalid slug: \"{slug}\". {why}"),
        ))
    };
    if slug.is_empty() || slug.starts_with('/') || slug.split('/').any(|segment| segment == "..") {
        return bad("Slugs cannot be empty, start with /, or contain path traversal.");
    }
    if slug
        .chars()
        .any(|c| matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}'))
    {
        return bad("Slugs cannot contain control characters.");
    }
    if slug
        .chars()
        .any(|c| matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
    {
        return bad("Slugs cannot contain bidirectional/RTL override characters.");
    }
    if slug.contains('\\') {
        return bad("Backslashes are not allowed in slugs.");
    }
    let lower = slug.to_lowercase();
    if lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") {
        return bad("URL-encoded path separators are not allowed in slugs.");
    }
    // The one slug normal form (`normalizeSlug`, src/core/utils.ts): lowercase, then Unicode NFC. NFC runs last because
    // lowercasing can leave a sequence that is not composed.
    Ok(normal_slug(&lower))
}

/// `normalizeSlug`: lowercase, then Unicode NFC.
fn normal_slug(slug: &str) -> String {
    unicode_normalization::UnicodeNormalization::nfc(slug.to_lowercase().as_str()).collect()
}

fn blank(text: &str) -> bool {
    text.trim().is_empty()
}

/// `sanitizeText`: a NUL byte cannot be stored in text.
pub(crate) fn clean(text: &str) -> String {
    text.replace('\0', "")
}

/// `contentHash` of `src/core/utils.ts`: SHA-256 over
/// `{title, type, compiled_truth, timeline, frontmatter, tags}` as compact JSON, the frontmatter
/// without its ephemeral keys and without `tags`, the tags sorted. Not guaranteed byte-identical
/// to the TypeScript digest for numbers and odd strings; callers that need parity pass
/// `content_hash`.
pub fn content_hash(input: &PageInput) -> String {
    let mut frontmatter = input.frontmatter.clone().unwrap_or_default();
    for key in HASH_EPHEMERAL_KEYS {
        frontmatter.shift_remove(*key);
    }
    let from_frontmatter = frontmatter.shift_remove("tags");
    let raw_tags: Option<Vec<String>> = match (&input.tags, from_frontmatter) {
        (Some(tags), _) => Some(tags.clone()),
        (None, Some(Value::Array(items))) => Some(
            items
                .iter()
                .map(|v| match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                })
                .collect(),
        ),
        _ => None,
    };
    let mut tags = raw_tags.unwrap_or_default();
    tags.sort();
    let envelope = json!({
        "title": input.title,
        "type": input.page_type,
        "compiled_truth": input.compiled_truth,
        "timeline": input.timeline.clone().unwrap_or_default(),
        "frontmatter": frontmatter,
        "tags": tags,
    });
    let digest = Sha256::digest(serde_json::to_vec(&envelope).unwrap_or_default());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn page_key(source_id: &str, slug: &str) -> Vec<u8> {
    keys::page(source_id, slug)
}

pub(crate) fn read_page(
    read: &dyn KvRead,
    source_id: &str,
    slug: &str,
) -> Result<Option<PageRecord>> {
    if source_id.contains('\0') || slug.contains('\0') {
        return Ok(None);
    }
    get_json(read, &page_key(source_id, slug))
}

pub(crate) fn read_page_by_id(read: &dyn KvRead, id: u64) -> Result<Option<PageRecord>> {
    let Some(key) = read.get(&keys::page_id(id))? else {
        return Ok(None);
    };
    get_json(read, &key)
}

/// Stores a page record and its id key, keeps its origin key (`o`) in step with it, and calls the
/// page index hook (`page_index::reindex_page`) and the page projection hook
/// (`page_projection::queue_page_projection`) with the record as stored before and after. It
/// also sets the sticky member-access flag for a page with `readable_by` (`access_flag`).
///
/// The record's `trust_tier` and `write_origin` are stamped first, as PGLite's
/// `trust_tier_stamp` trigger stamps every row written to `pages` (see [`stamp_page_trust`]).
/// Before that, a write that stores a content hash tombstoned in its source is refused with
/// `purged_content`, as the `pages_refuse_purged` trigger refuses it
/// (`facts::page_purges::refuse_purged_page`).
pub(crate) fn write_page(tx: &mut dyn KvWrite, record: &PageRecord) -> Result<()> {
    write_page_as(tx, record, false, None)
}

/// [`write_page`] for a write that also sets the page's `trust_tier` and `write_origin` columns
/// (`UPDATE pages SET trust_tier=…, write_origin=…`, the derived-tier lowering of
/// `lowerTrustTier`): the stamp reads the set tier as the write's new tier and keeps the set
/// origin, as PGLite's `trust_tier_stamp` trigger does for an UPDATE that names both columns.
pub(crate) fn write_page_setting_trust(
    tx: &mut dyn KvWrite,
    record: &PageRecord,
    set: Option<(crate::trust::TrustTier, Option<Value>)>,
) -> Result<()> {
    write_page_as(tx, record, false, set)
}

/// `write_page` for a statement that SETs `title` and `timeline` whatever their values: PGLite's search vector trigger
/// (`BEFORE INSERT OR UPDATE OF title, timeline`) then fires also when they are unchanged, and the vector it builds can
/// have grown since (a timeline entry added, an entry's cutoff passed, a lead published), so the check and the
/// sealed search timeline's forgetting run every time.
pub(crate) fn write_page_setting_vector(tx: &mut dyn KvWrite, record: &PageRecord) -> Result<()> {
    write_page_as(tx, record, true, None)
}

fn write_page_as(
    tx: &mut dyn KvWrite,
    record: &PageRecord,
    sets_vector: bool,
    set: Option<(crate::trust::TrustTier, Option<Value>)>,
) -> Result<()> {
    let before = read_page_by_id(&*tx, record.id)?;
    crate::facts::page_purges::refuse_purged_page(&*tx, before.as_ref(), record)?;
    let ceiling = guard_guest_page(&*tx, before.as_ref(), record)?;
    let mut stamped = stamp_page_trust(before.as_ref(), record, set)?;
    cap_page_tier(&mut stamped, ceiling);
    // `gbrain_stamp_revision_attribution`: the actor of the write that set the live revision.
    stamped.revision_receipt = crate::write_receipt::stamp_revision(
        before
            .as_ref()
            .map(|b| (&b.revision_receipt, b.knowledge_revision.as_str())),
        &record.revision_receipt,
        &record.knowledge_revision,
    )?;
    store_page(tx, before.as_ref(), &stamped, sets_vector)
}

/// Rewrites a stored page record in place (an `UPDATE pages` that leaves `write_origin` as it is), with the
/// origin's depth room [`write_page`] gives it, so a page stored with a deep origin can still be updated.
pub(crate) fn put_page_record(tx: &mut dyn KvWrite, page: &PageRecord) -> Result<()> {
    put_origin_record(
        tx,
        &page_key(&page.source_id, &page.slug),
        page,
        page.write_origin.as_ref(),
    )
}

/// Rewrites a stored version record in place (an `UPDATE page_versions`), with the origin's depth room the
/// snapshot writer gives it, so a version stored with a deep origin can still be updated.
pub(crate) fn put_version_record(tx: &mut dyn KvWrite, version: &VersionRecord) -> Result<()> {
    let key = keys::version(version.page_id, version.id);
    put_origin_record(tx, &key, version, version.write_origin.as_ref())
}

/// Page and version records use the ordinary depth guard unless an origin needs
/// extra room. In that case the plain record reader checks the limit on every field.
fn put_origin_record<T: Serialize>(
    tx: &mut dyn KvWrite,
    key: &[u8],
    record: &T,
    origin: Option<&Value>,
) -> Result<()> {
    if origin.is_none() {
        return put_json(tx, key, record);
    }
    let bytes = serde_json::to_vec(record)?;
    if crate::json_depth(&bytes) > crate::READABLE_JSON_DEPTH
        && crate::jsonb::plain::from_record_slice(&bytes).is_err()
    {
        // Too deep even with the origin's extra room: refuse it as `put_json` refuses a record with no
        // origin, so the error is the same whether or not an origin is present.
        return put_json(tx, key, record);
    }
    tx.put(key, &bytes)
}

/// Stores a page record whose trust is already stamped: the rest of [`write_page`]. `sets_vector`
/// says the write sets the title and timeline whatever their values.
fn store_page(
    tx: &mut dyn KvWrite,
    before: Option<&PageRecord>,
    record: &PageRecord,
    sets_vector: bool,
) -> Result<()> {
    // A write that sets the title or timeline fires PGLite's search vector trigger. It builds the vector before the
    // row is stored, and its error ("string is too long for tsvector") aborts the write. A write that does not set
    // them fires it only when they changed.
    if sets_vector
        || before.is_none_or(|b| b.title != record.title || b.timeline != record.timeline)
    {
        crate::keyword::check_page_vector(&*tx, record)?;
        if before.is_some() {
            forget_search_timeline(tx, record.id)?;
        }
    }
    let key = page_key(&record.source_id, &record.slug);
    put_origin_record(tx, &key, record, record.write_origin.as_ref())?;
    tx.put(&keys::page_id(record.id), &key)?;
    index_origin(tx, before, Some(record))?;
    crate::page_index::reindex_page(tx, before, Some(record))?;
    crate::access_flag::mark_restricted(tx, record)?;
    crate::page_projection::queue_page_projection(tx, before, Some(record))
}

/// `restorePageTrust` (PGLite `UPDATE pages SET trust_tier=$2, write_origin=$3::text::jsonb WHERE
/// id=$1`): the page's tier and origin set back, through the same trust stamp the `trust_tier_stamp`
/// trigger applies to that UPDATE. A raise is kept only under a promotion that covers it (the caller's
/// `withTrustPromotion`); otherwise an undeclared writer is refused and a declared one keeps the
/// stored tier. The origin is the one the statement sets. Nothing for an unknown page id.
pub(crate) fn restore_page_trust_in(
    tx: &mut dyn KvWrite,
    id: u64,
    tier: crate::trust::TrustTier,
    origin: Option<Value>,
) -> Result<()> {
    use crate::trust::{OriginStamp, StampRow, TrustTable, TrustTier, stamp};
    let Some(before) = read_page_by_id(&*tx, id)? else {
        return Ok(());
    };
    let context = crate::write_trust::stamp_context::current()?;
    let row = StampRow::Update {
        old: TrustTier::stored(before.trust_tier.as_deref()),
        new: tier,
        content_changed: false,
        origin_set: true,
    };
    let ceiling = guard_guest_page(&*tx, Some(&before), &before)?;
    let stamped = stamp(&context, TrustTable::Pages, row)?;
    let mut record = before.clone();
    let tier = crate::guest_sources::cap_at(stamped.tier, ceiling);
    record.trust_tier = (tier != TrustTier::Unknown).then(|| tier.as_str().to_owned());
    record.write_origin = match stamped.origin {
        OriginStamp::Keep => origin,
        OriginStamp::Set(set) => set,
    };
    store_page(tx, Some(&before), &record, false)
}

/// `record` with the trust tier and origin PGLite's `trust_tier_stamp` trigger would store, under
/// the write trust context of the open write (`write_trust::stamp_context`).
///
/// A new page (no stored record under its id) is an INSERT: the record's own tier is what the
/// caller supplied, kept only under backfill. A stored page is an UPDATE. No store writer sets a
/// page's tier or origin itself (PGLite's `putPage` and the other page writes leave both columns
/// out of their `SET`), so the update starts from the stored tier and origin, whatever the record
/// carries: a record built before an earlier write in the same transaction restamped the page
/// cannot lower or replace them. The content columns are `TrustTable::Pages.content_columns`, with
/// the frontmatter compared without the trust-ephemeral keys.
///
/// `set` is the tier and origin an UPDATE names itself (`write_page_setting_trust`); on an insert
/// it is ignored, because no store insert names them.
fn stamp_page_trust(
    before: Option<&PageRecord>,
    record: &PageRecord,
    set: Option<(crate::trust::TrustTier, Option<Value>)>,
) -> Result<PageRecord> {
    use crate::trust::{
        OriginStamp, StampRow, TrustTable, TrustTier, page_frontmatter_content_exact, stamp,
    };
    let context = crate::write_trust::stamp_context::current()?;
    // `gbrain_stamp_revision_attribution` casts the request on every row written to `pages`.
    context.attribution.refuse_request_not_uuid()?;
    let tier_of = |page: &PageRecord| TrustTier::stored(page.trust_tier.as_deref());
    let (row, stored_origin) = match before {
        None => (
            StampRow::Insert {
                supplied: tier_of(record),
            },
            record.write_origin.clone(),
        ),
        Some(old) => {
            let content_changed = old.source_id != record.source_id
                || old.slug != record.slug
                || old.page_type != record.page_type
                || old.page_kind != record.page_kind
                || old.title != record.title
                || old.compiled_truth != record.compiled_truth
                || old.timeline != record.timeline
                || old.deleted_at_us != record.deleted_at_us
                || page_frontmatter_content_exact(&old.frontmatter)
                    != page_frontmatter_content_exact(&record.frontmatter);
            match set {
                None => (
                    StampRow::Update {
                        old: tier_of(old),
                        new: tier_of(old),
                        content_changed,
                        origin_set: false,
                    },
                    old.write_origin.clone(),
                ),
                Some((tier, origin)) => (
                    StampRow::Update {
                        old: tier_of(old),
                        new: tier,
                        content_changed,
                        origin_set: origin != old.write_origin,
                    },
                    origin,
                ),
            }
        }
    };
    let stamped = stamp(&context, TrustTable::Pages, row)?;
    let mut out = record.clone();
    out.trust_tier = (stamped.tier != TrustTier::Unknown).then(|| stamped.tier.as_str().to_owned());
    out.write_origin = match stamped.origin {
        OriginStamp::Keep => stored_origin,
        OriginStamp::Set(origin) => origin,
    };
    Ok(out)
}

/// The guest-source rules of the trust trigger for this page write (guest_sources.rs `guard_page`): the content
/// compared is the stamp's, without `deleted_at`, so a soft delete or restore passes. Answers the ceiling to cap at.
fn guard_guest_page(
    read: &dyn KvRead,
    before: Option<&PageRecord>,
    record: &PageRecord,
) -> Result<Option<crate::trust::TrustTier>> {
    use crate::guest_sources::{GuardOp, guard_page};
    let op = match before {
        None => GuardOp::Insert,
        Some(old) => GuardOp::Update {
            content_changed: old.source_id != record.source_id
                || old.slug != record.slug
                || old.page_type != record.page_type
                || old.page_kind != record.page_kind
                || old.title != record.title
                || old.compiled_truth != record.compiled_truth
                || old.timeline != record.timeline
                || crate::trust::page_frontmatter_content_exact(&old.frontmatter)
                    != crate::trust::page_frontmatter_content_exact(&record.frontmatter),
        },
    };
    let context = crate::write_trust::stamp_context::current()?;
    guard_page(
        read,
        before.map(|b| b.source_id.as_str()),
        &record.source_id,
        op,
        &context,
    )
}

/// A stamped page's tier capped at its guest source's ceiling, on every exit of the trigger.
fn cap_page_tier(page: &mut PageRecord, ceiling: Option<crate::trust::TrustTier>) {
    let tier = crate::trust::TrustTier::stored(page.trust_tier.as_deref());
    let capped = crate::guest_sources::cap_at(tier, ceiling);
    if capped != tier {
        page.trust_tier =
            (capped != crate::trust::TrustTier::Unknown).then(|| capped.as_str().to_owned());
    }
}

/// An origin (`source_path`) in the form PGLite compares two of them: as stored, and on Windows
/// with `\` read as `/` and case folded (`originKey` of `persistence/origin-guard.ts`).
pub(crate) fn origin_key(path: &str) -> String {
    if cfg!(windows) {
        path.replace('\\', "/").to_lowercase()
    } else {
        path.to_owned()
    }
}

/// The origin a page claims: its `source_path` while the page is live and the path is not empty.
pub(crate) fn claimed_origin(page: &PageRecord) -> Option<String> {
    match (&page.source_path, page.deleted_at_us) {
        (Some(path), None) if !path.is_empty() => Some(origin_key(path)),
        _ => None,
    }
}

/// Moves a page's `o` key from what `before` claimed to what `after` claims.
fn index_origin(
    tx: &mut dyn KvWrite,
    before: Option<&PageRecord>,
    after: Option<&PageRecord>,
) -> Result<()> {
    let key = |page: &PageRecord| {
        claimed_origin(page).map(|origin| keys::page_origin(&page.source_id, &origin, page.id))
    };
    let (old, new) = (before.and_then(key), after.and_then(key));
    if old == new {
        return Ok(());
    }
    if let Some(old) = old {
        tx.delete(&old)?;
    }
    match new {
        Some(new) => tx.put(&new, &[]),
        None => Ok(()),
    }
}

/// The slugs of the live pages of `source_id`, other than page `except`, that record `origin`.
fn origin_holders(
    read: &dyn KvRead,
    source_id: &str,
    origin: &str,
    except: Option<u64>,
) -> Result<Vec<String>> {
    let wanted = origin_key(origin);
    let mut ids = Vec::new();
    scan_prefix(
        read,
        &keys::page_origin_prefix(source_id, &wanted),
        false,
        &mut |k, _| {
            ids.extend(k.len().checked_sub(8).and_then(|at| keys::be8(&k[at..])));
            true
        },
    )?;
    let mut slugs = Vec::new();
    for id in ids.into_iter().filter(|id| Some(*id) != except) {
        if let Some(page) = read_page_by_id(read, id)?
            && page.source_id == source_id
            && claimed_origin(&page).as_deref() == Some(wanted.as_str())
        {
            slugs.push(page.slug);
        }
    }
    slugs.sort();
    Ok(slugs)
}

/// `assertOriginUnclaimed` (`persistence/origin-guard.ts`) for a write that leaves page `slug` of
/// `source_id` live: `target` is the page as stored (`None` for an insert) and `source_path` the
/// origin the write records (`None` keeps the stored one). Refuses with `origin_claimed` when
/// another live page of the source records that origin, unless the target is live and already
/// records it. An empty origin is never checked.
pub(crate) fn assert_origin_unclaimed(
    read: &dyn KvRead,
    source_id: &str,
    slug: &str,
    target: Option<&PageRecord>,
    source_path: Option<&str>,
) -> Result<()> {
    let Some(origin) = source_path
        .or_else(|| target.and_then(|page| page.source_path.as_deref()))
        .filter(|origin| !origin.is_empty())
    else {
        return Ok(());
    };
    if let Some(page) = target
        && page.deleted_at_us.is_none()
        && page.source_path.as_deref().map(origin_key) == Some(origin_key(origin))
    {
        return Ok(());
    }
    let holders = origin_holders(read, source_id, origin, target.map(|page| page.id))?;
    if holders.is_empty() {
        return Ok(());
    }
    Err(StoreError::new(
        ORIGIN_CLAIMED,
        json!({
            "source_id": source_id,
            "source_path": origin,
            "holders": holders,
            "slug": target.map_or(slug, |page| page.slug.as_str()),
        })
        .to_string(),
    ))
}

pub(crate) fn next_id(tx: &mut dyn KvWrite, name: &str) -> Result<u64> {
    tx.allocate(&keys::meta(name), 1)
}

pub(crate) fn all_pages(read: &dyn KvRead) -> Result<Vec<PageRecord>> {
    let mut out = Vec::new();
    let mut failure = None;
    scan_prefix(read, &[keys::PAGE], false, &mut |_, v| {
        match serde_json::from_slice::<PageRecord>(v) {
            Ok(record) => out.push(record),
            Err(e) => failure = Some(StoreError::from(e)),
        }
        failure.is_none()
    })?;
    failure.map_or(Ok(out), Err)
}

/// Whether the page is excluded from reads until its derived fields are recomputed.
///
/// The rederive marker belongs to the page domain even though its storage implementation lives in
/// `generations`: page readers should not need to depend on that implementation detail.
pub(crate) fn rederive_hidden(read: &dyn KvRead, page_id: u64) -> Result<bool> {
    page_marked(read, page_id)
}

/// The sources a read covers: `source_ids` when not empty, else `source_id`, else every source
/// (`default` first).
pub(crate) fn scope_sources(
    read: &dyn KvRead,
    source_id: &Option<String>,
    source_ids: &Option<Vec<String>>,
) -> Result<Vec<String>> {
    if let Some(ids) = source_ids.as_ref().filter(|ids| !ids.is_empty()) {
        return Ok(ids.clone());
    }
    if let Some(id) = source_id.as_ref().filter(|id| !id.is_empty()) {
        return Ok(vec![id.clone()]);
    }
    let mut ids: Vec<String> = all_sources(read)?.into_iter().map(|r| r.id).collect();
    ids.sort_by(|a, b| {
        (b == DEFAULT_SOURCE)
            .cmp(&(a == DEFAULT_SOURCE))
            .then_with(|| a.cmp(b))
    });
    Ok(ids)
}

/// The sources a snapshot read tries, in PGLite's order: the first of `source_ids` (else
/// `default`) first, then by id.
fn snapshot_sources(read: &dyn KvRead, scope: &ReadScope) -> Result<Vec<String>> {
    let mut ids = scope_sources(read, &scope.source_id, &scope.source_ids)?;
    let first = scope
        .source_ids
        .as_ref()
        .and_then(|ids| ids.first())
        .map_or(DEFAULT_SOURCE, String::as_str)
        .to_string();
    ids.sort_by(|a, b| (*b == first).cmp(&(*a == first)).then_with(|| a.cmp(b)));
    ids.dedup();
    Ok(ids)
}

/// The page a snapshot read answers, in PGLite's `readPageSnapshot` order: the exact slug first,
/// then (under `resolve_alias`) the canonical pages of the slug's aliases; within each, the
/// first of `source_ids` (else `default`) first, then by source id. Under
/// `require_unambiguous`, more than one candidate is `page_ambiguous`.
fn snapshot_page(read: &dyn KvRead, slug: &str, scope: &ReadScope) -> Result<Option<PageRecord>> {
    let sources = snapshot_sources(read, scope)?;
    let mut candidates = Vec::new();
    for id in &sources {
        if let Some(page) = read_page(read, id, slug)?
            && snapshot_visible(read, &page, scope)?
        {
            candidates.push(page);
        }
    }
    let exact_found = !candidates.is_empty();
    if scope.resolve_alias && (scope.require_unambiguous || !exact_found) {
        for id in &sources {
            if let Some(page) = alias_target(read, id, slug, scope)? {
                candidates.push(page);
            }
        }
    }
    if scope.require_unambiguous && candidates.len() > 1 {
        return Err(StoreError::new(
            PAGE_AMBIGUOUS,
            "Multiple readable pages match this identifier.",
        ));
    }
    Ok(candidates.into_iter().next())
}

/// The readable page the alias `slug` of `source` names, as the alias branch of PGLite's
/// snapshot statement joins it: the alias's source exists (and, unless `include_deleted`, is not
/// archived), the canonical slug differs from `slug`, and under `preserve_exact_identity` the
/// source has no page at `slug` in any deleted state.
fn alias_target(
    read: &dyn KvRead,
    source: &str,
    slug: &str,
    scope: &ReadScope,
) -> Result<Option<PageRecord>> {
    let Some(alias) = crate::aliases::read_slug_alias(read, source, slug)? else {
        return Ok(None);
    };
    if alias.canonical_slug == slug
        || crate::sources::read_source(read, source)?
            .is_none_or(|s| s.archived && !scope.include_deleted)
        || (scope.preserve_exact_identity && read_page(read, source, slug)?.is_some())
    {
        return Ok(None);
    }
    match read_page(read, source, &alias.canonical_slug)? {
        Some(page) if snapshot_visible(read, &page, scope)? => Ok(Some(page)),
        _ => Ok(None),
    }
}

/// Whether a snapshot read may answer `page`: live unless `include_deleted`, in a live source
/// under `require_live_source`, and not hidden by the `exclude_private` page policy.
fn snapshot_visible(read: &dyn KvRead, page: &PageRecord, scope: &ReadScope) -> Result<bool> {
    if !scope.include_deleted && page.deleted_at_us.is_some() {
        return Ok(false);
    }
    if scope.require_live_source
        && crate::sources::read_source(read, &page.source_id)?.is_none_or(|s| s.archived)
    {
        return Ok(false);
    }
    match &scope.exclude_private {
        Some(policy) => Ok(!page_hidden(read, page, policy)?),
        None => Ok(true),
    }
}

pub(crate) fn find_in_scope(
    read: &dyn KvRead,
    slug: &str,
    source_id: &Option<String>,
    source_ids: &Option<Vec<String>>,
    include_deleted: bool,
) -> Result<Option<PageRecord>> {
    for id in scope_sources(read, source_id, source_ids)? {
        if let Some(page) = read_page(read, &id, slug)?
            && (include_deleted || page.deleted_at_us.is_none())
        {
            return Ok(Some(page));
        }
    }
    Ok(None)
}

fn parse_date(text: &str, what: &str) -> Result<i64> {
    let full = if text.len() == 10 {
        format!("{text}T00:00:00Z")
    } else {
        text.to_string()
    };
    parse_iso(&full).ok_or_else(|| {
        StoreError::invalid(format!(
            "{what} must be an ISO timestamp ending in Z or YYYY-MM-DD"
        ))
    })
}

/// `assertPageRevision`: the page (deleted or not) must be at the revision the caller expects.
fn assert_revision(existing: Option<&PageRecord>, options: &PutPageOptions) -> Result<()> {
    if let Some(Some(revision)) = &options.expected_revision
        && !crate::env::is_uuid(revision)
    {
        return Err(StoreError::invalid(
            "expectedRevision must be a UUID revision",
        ));
    }
    if options.force == Some(true) && options.expected_revision.is_some() {
        return Err(StoreError::invalid(
            "force and expectedRevision are mutually exclusive",
        ));
    }
    if options.force == Some(true) {
        return Ok(());
    }
    let current = existing.map(|p| p.knowledge_revision.as_str());
    let expected = options
        .expected_revision
        .as_ref()
        .and_then(|e| e.as_deref())
        .map(str::to_lowercase);
    if current != expected.as_deref() {
        let required = options.expected_revision.is_none() && current.is_some();
        return Err(StoreError::new(
            if required {
                REVISION_REQUIRED
            } else {
                REVISION_CONFLICT
            },
            match (current, &options.expected_revision) {
                (None, _) => "The page no longer exists at the expected revision.",
                (Some(_), None) => "The page already exists; an expected revision is required.",
                (Some(_), Some(None)) => {
                    "The page was created after it was read. Read its current revision before retrying."
                }
                _ => {
                    "The page changed after it was read. Read its current revision before retrying."
                }
            },
        ));
    }
    Ok(())
}

/// The message of PGLite's `pages_body_storage_chk`, the CHECK that keeps a segmented page's body columns NULL.
pub(crate) const BODY_STORAGE_CHECK: &str =
    "new row for relation \"pages\" violates check constraint \"pages_body_storage_chk\"";

/// Segmented guard (shared item 11). `putPage` writes the body as one string, and PGLite's `pages_body_storage_chk`
/// refuses that over a segmented page, live or soft-deleted: its `ON CONFLICT` update sets `compiled_truth` and leaves
/// `body_storage = 'segmented'`. A NULL body marks the segmented page here. Runs after the empty-overwrite check, as
/// PGLite's order is; the write stores nothing.
fn assert_body_inline(existing: Option<&PageRecord>) -> Result<()> {
    if existing.is_some_and(|page| page.compiled_truth.is_null()) {
        return Err(StoreError::new(CONSTRAINT_VIOLATION, BODY_STORAGE_CHECK));
    }
    Ok(())
}

/// PGLite's `PROTECTED_MARKER` (`src/core/search/safe-chunks.ts`): `<!--- gbrain:(facts|takes):(begin|end) -->`.
pub(crate) fn has_protected_text(text: &str) -> bool {
    ["facts", "takes"].iter().any(|kind| {
        ["begin", "end"]
            .iter()
            .any(|edge| text.contains(&format!("<!--- gbrain:{kind}:{edge} -->")))
    })
}

/// The chunker version `putPage` stores on a new page: PGLite's `Math.min(chunker_version ?? 0, fence - 1)`,
/// bound as a smallint.
fn new_page_chunker_version(given: Option<f64>) -> Result<i16> {
    let version = given
        .unwrap_or(0.0)
        .min(f64::from(SAFE_FENCE_CHUNKER_VERSION - 1));
    if !version.is_finite() || version.fract() != 0.0 {
        return Err(StoreError::new(
            INVALID_ARGUMENT,
            format!("invalid input syntax for type smallint: \"{version}\""),
        ));
    }
    if version < f64::from(i16::MIN) {
        return Err(StoreError::new(
            INVALID_ARGUMENT,
            format!("value \"{version}\" is out of range for type smallint"),
        ));
    }
    Ok(version as i16)
}

/// PGLite's `bodyWriteChunkVersion`: an unchanged body keeps the stored version; a changed body that
/// is or was protected, or whose page was already marked, is -1; any other changed body drops below
/// the safe fence, so its old fragments are never certified.
fn body_write_chunker_version(
    old: &PageRecord,
    compiled_truth: &str,
    timeline: &str,
) -> Option<i16> {
    if old.compiled_truth == compiled_truth && old.timeline == timeline {
        return old.chunker_version;
    }
    let stored = old.chunker_version.unwrap_or(0);
    if stored < 0
        || has_protected_text(&old.compiled_truth)
        || has_protected_text(&old.timeline)
        || has_protected_text(compiled_truth)
        || has_protected_text(timeline)
    {
        return Some(-1);
    }
    Some(stored.min(SAFE_FENCE_CHUNKER_VERSION - 1))
}

/// Inserts or updates a page inside the caller's write transaction. Returns the stored record.
pub(crate) fn put_page_in(
    tx: &mut dyn KvWrite,
    env: &dyn Env,
    slug: &str,
    input: &PageInput,
    options: &PutPageOptions,
) -> Result<PageRecord> {
    let slug = validate_slug(slug)?;
    let source_id = options
        .source_id
        .clone()
        .unwrap_or_else(|| DEFAULT_SOURCE.into());
    let _upsert = crate::write_scope::grant::page_upsert(page_key(&source_id, &slug));
    require_source(&*tx, &source_id)?;
    let existing = read_page(&*tx, &source_id, &slug)?;
    if options.expected_revision.is_some() || options.force.is_some() {
        assert_revision(existing.as_ref(), options)?;
    }
    if input
        .source_path
        .as_deref()
        .is_some_and(|path| path.contains('\0'))
    {
        return Err(StoreError::invalid(
            "putPage: source_path contains a NUL byte",
        ));
    }
    assert_origin_unclaimed(
        &*tx,
        &source_id,
        &slug,
        existing.as_ref(),
        input.source_path.as_deref(),
    )?;
    // A segmented shell's NULL body is not blank: PGLite refuses an empty write over it too.
    if blank(&input.compiled_truth)
        && !options.allow_empty_overwrite
        && let Some(prior) = existing.as_ref().filter(|p| p.deleted_at_us.is_none())
        && (prior.compiled_truth.is_null() || !blank(&prior.compiled_truth))
    {
        let size = if prior.compiled_truth.is_null() {
            "segmented".to_string()
        } else {
            format!("{} chars", prior.compiled_truth.chars().count())
        };
        return Err(StoreError::new(
            EMPTY_OVERWRITE,
            format!(
                "putPage: refusing to overwrite non-empty page '{slug}' ({size}) with an empty body - likely a read-modify-write that read empty. Pass {{ allowEmptyOverwrite: true }} to force, or deletePage to remove it."
            ),
        ));
    }
    assert_body_inline(existing.as_ref())?;
    let now = env.now_micros();
    let effective_date = input
        .effective_date
        .as_deref()
        .map(|d| parse_date(d, "effective_date"))
        .transpose()?;
    let provenance =
        input.source_kind.is_some() || input.source_uri.is_some() || input.ingested_via.is_some();
    let hash = match &input.content_hash {
        Some(h) if !h.is_empty() => h.clone(),
        _ => content_hash(input),
    };
    let frontmatter = input.frontmatter.clone().unwrap_or_default();
    let title = clean(&input.title);
    let compiled_truth = clean(&input.compiled_truth);
    let timeline = clean(input.timeline.as_deref().unwrap_or(""));
    let page_kind = input.page_kind.clone().unwrap_or_else(|| "markdown".into());
    let new_version = new_page_chunker_version(input.chunker_version)?;

    let existed = existing.is_some();
    let record = match existing {
        None => PageRecord {
            id: next_id(tx, NEXT_PAGE_ID)?,
            source_id,
            slug,
            page_type: input.page_type.clone(),
            page_kind,
            title,
            compiled_truth: compiled_truth.into(),
            timeline: timeline.into(),
            frontmatter: frontmatter.into(),
            content_hash: Some(hash),
            chunker_version: Some(new_version),
            source_path: input.source_path.clone(),
            knowledge_revision: env.new_uuid(),
            text_projection_revision: None,
            created_at_us: now,
            updated_at_us: now,
            deleted_at_us: None,
            effective_date_us: effective_date,
            effective_date_source: input.effective_date_source.clone(),
            import_filename: input.import_filename.clone(),
            source_kind: input.source_kind.clone(),
            source_uri: input.source_uri.clone(),
            database_only_reason: None,
            ingested_via: input.ingested_via.clone(),
            ingested_at_us: provenance.then_some(now),
            tags: Vec::new(),
            tag_sources: BTreeMap::new(),
            trust_tier: None,
            write_origin: None,
            version_history_gap_at_us: None,
            revision_receipt: RevisionReceipt::default(),
        },
        Some(old) => {
            let canonical_changed = old.page_type != input.page_type
                || old.page_kind != page_kind
                || old.title != title
                || old.compiled_truth != compiled_truth
                || old.timeline != timeline
                || old.frontmatter != frontmatter
                || old.deleted_at_us.is_some();
            let (knowledge_revision, projection) = if canonical_changed {
                (env.new_uuid(), None)
            } else {
                (
                    old.knowledge_revision.clone(),
                    old.text_projection_revision.clone(),
                )
            };
            let chunker_version = body_write_chunker_version(&old, &compiled_truth, &timeline);
            PageRecord {
                chunker_version,
                page_type: input.page_type.clone(),
                page_kind,
                title,
                compiled_truth: compiled_truth.into(),
                timeline: timeline.into(),
                frontmatter: frontmatter.into(),
                content_hash: Some(hash),
                knowledge_revision,
                text_projection_revision: projection,
                updated_at_us: now,
                deleted_at_us: None,
                effective_date_us: effective_date.or(old.effective_date_us),
                effective_date_source: input
                    .effective_date_source
                    .clone()
                    .or(old.effective_date_source.clone()),
                import_filename: input
                    .import_filename
                    .clone()
                    .or(old.import_filename.clone()),
                source_path: input.source_path.clone().or(old.source_path.clone()),
                source_kind: input.source_kind.clone().or(old.source_kind.clone()),
                source_uri: input.source_uri.clone().or(old.source_uri.clone()),
                // PGLite's `putPage` drops the detached, origin twin and read-only mirror markers once the write
                // names a file again.
                database_only_reason: if input.source_path.is_some()
                    && clears_database_only(old.database_only_reason.as_deref())
                {
                    None
                } else {
                    old.database_only_reason.clone()
                },
                ingested_via: input.ingested_via.clone().or(old.ingested_via.clone()),
                ingested_at_us: if provenance {
                    Some(now)
                } else {
                    old.ingested_at_us
                },
                ..old
            }
        }
    };
    // PGLite's `trg_pages_search_vector` (BEFORE INSERT OR UPDATE OF title, timeline) rewrites the
    // page keyword vector on every `putPage`, also when the values are unchanged.
    // `putPage` is `INSERT ... ON CONFLICT DO UPDATE`: the `BEFORE INSERT` purge trigger fires for the
    // insert attempt, so a tombstoned hash is refused here even when the page already holds it.
    crate::facts::page_purges::refuse_purged_page(&*tx, None, &record)?;
    // The trust trigger's guest rules fire for the insert attempt too: a page that already exists is refused as a
    // create (`source_writer_restricted` ... create its pages) before the update's own check runs.
    if existed {
        guard_guest_page(&*tx, None, &record)?;
    }
    write_page_setting_vector(tx, &record)?;
    if let Some(stamp) = &options.contextual_retrieval {
        crate::aliases::stamp_contextual_retrieval(tx, record.id, stamp)?;
    }
    let mut record = record;
    if options.index == Some(false) {
        return Ok(record);
    }
    match &options.chunks {
        Some(chunks) => replace_chunks(tx, &mut record, chunks, true, false, false)?,
        None if record.text_projection_revision.as_deref()
            != Some(record.knowledge_revision.as_str()) =>
        {
            let chunks = auto_chunks(&record);
            replace_chunks(tx, &mut record, &chunks, true, false, false)?
        }
        None => {}
    }
    Ok(record)
}

pub(crate) fn tag_change(tx: &mut dyn KvWrite, env: &dyn Env, page: &mut PageRecord) -> Result<()> {
    page.knowledge_revision = env.new_uuid();
    page.text_projection_revision = None;
    write_page(tx, page)
}

pub(crate) const TAG_ADDED: &str = "added";
pub(crate) const TAG_FRONTMATTER: &str = "frontmatter";

/// Adds `tags` to the page with PGLite's claim rules: an explicit add claims each tag `added`; a
/// `frontmatter` claim marks a new tag and adopts only an unclaimed legacy one. A new tag
/// advances the page revision, as PGLite's `tags_knowledge_revision` trigger does; a claim that
/// changes alone does not. Writes the page only when something changed.
fn claim_tags<'a>(
    tx: &mut dyn KvWrite,
    env: &dyn Env,
    page: &mut PageRecord,
    tags: impl IntoIterator<Item = &'a str>,
    frontmatter: bool,
) -> Result<()> {
    let mut added = false;
    let mut claimed = false;
    for tag in tags {
        let tag = clean(tag);
        if !page.tags.contains(&tag) {
            page.tags.push(tag.clone());
            added = true;
        }
        let claim = match page.tag_sources.get(&tag) {
            None if frontmatter => TAG_FRONTMATTER,
            Some(_) if frontmatter => continue,
            Some(current) if current == TAG_ADDED => continue,
            _ => TAG_ADDED,
        };
        page.tag_sources.insert(tag, claim.to_string());
        claimed = true;
    }
    if added {
        tag_change(tx, env, page)
    } else if claimed {
        write_page(tx, page)
    } else {
        Ok(())
    }
}

/// The page move of `updateSlug`: `UPDATE pages SET slug = new, updated_at = now()`. `page` is
/// the record as stored. The page keeps its id, so its chunks, links, tags, timeline and versions
/// follow it with no change. A new slug takes a new `knowledge_revision` and clears
/// `text_projection_revision`, as the `gbrain_advance_page_revision` trigger does; the same slug
/// changes only `updated_at`. `new_slug` goes through `validate_slug`. Refuses with
/// `constraint_violation` when the source already holds a page (live or soft deleted) at the new
/// slug, and the caller then returns the error so the transaction keeps nothing. The caller
/// versions the page before, and records the alias after; this moves only the page.
// aliases (updateSlug) is the first caller.
pub(crate) fn rename_page(
    tx: &mut dyn KvWrite,
    env: &dyn Env,
    page: &PageRecord,
    new_slug: &str,
) -> Result<PageRecord> {
    let slug = validate_slug(new_slug)?;
    let mut moved = page.clone();
    moved.updated_at_us = env.now_micros();
    let renamed = slug != page.slug;
    if renamed {
        if read_page(&*tx, &page.source_id, &slug)?.is_some() {
            return Err(StoreError::new(
                CONSTRAINT_VIOLATION,
                format!(
                    "duplicate key value violates unique constraint: page \"{slug}\" already exists (source={})",
                    page.source_id
                ),
            ));
        }
        moved.slug = slug;
        moved.knowledge_revision = env.new_uuid();
        moved.text_projection_revision = None;
    }
    // Write the new key before deleting the old one: the page id key then always points at a
    // record that exists.
    write_page(tx, &moved)?;
    if renamed {
        tx.delete(&page_key(&page.source_id, &page.slug))?;
    }
    Ok(moved)
}

fn cmp_updated(a: &PageRecord, b: &PageRecord) -> Ordering {
    a.updated_at_us
        .cmp(&b.updated_at_us)
        .then_with(|| a.slug.cmp(&b.slug))
        .then_with(|| a.source_id.cmp(&b.source_id))
        .then_with(|| a.id.cmp(&b.id))
}

/// The `bodyGeneration` of a page snapshot: a segmented page's live body generation, which read
/// pins and restores of the page read (page-state/snapshot.ts). An inline page's snapshot has no
/// such key, as in PGLite.
pub(crate) fn add_body_generation(
    read: &dyn KvRead,
    page: &PageRecord,
    fields: &mut Map<String, Value>,
) -> Result<()> {
    if let Some((generation, _)) = crate::page_body::segmented_reference(read, page.id)? {
        fields.insert("bodyGeneration".into(), json!(generation));
    }
    Ok(())
}

impl Store {
    /// `readPageSnapshot(slug, opts)`: `{page, tags, revision, sourceIncarnation, withdrawals}`
    /// (with `globalPurges` and `globalPurgeRows` when the source has a `*` tombstone,
    /// `page_withdrawals.rs`, and `bodyGeneration` when the page is segmented) or `None` when the
    /// page is not visible in the scope.
    pub fn read_page_snapshot(&self, slug: &str, scope: &ReadScope) -> Result<Option<Value>> {
        let read = self.read()?;
        let found = if scope.exact_slug {
            snapshot_page(&*read, slug, scope)?
        } else {
            // The TypeScript read matches `p.slug = $1` on the spelling the caller sent (lowercased), so a page
            // stored before slugs were composed keeps its lowercase-only decomposed key and a read by that
            // spelling returns it, even beside a composed twin. A write stores the normal slug (lowercase, then
            // NFC; `validate_slug`), so a read by another spelling of a composed page finds it by the normal
            // spelling second.
            let lower = slug.to_lowercase();
            let normal = normal_slug(slug);
            let mut found = snapshot_page(&*read, &lower, scope)?;
            if found.is_none() && lower != normal {
                found = snapshot_page(&*read, &normal, scope)?;
            }
            found
        };
        let Some(page) = found else {
            return Ok(None);
        };
        let incarnation = crate::sources::read_source(&*read, &page.source_id)?
            .map(|s| s.incarnation)
            .unwrap_or_default();
        let mut tags = page.tags.clone();
        tags.sort();
        let mut snapshot = json!({
            "page": page.to_page_with_columns(&*read)?,
            "tags": tags,
            "revision": page.knowledge_revision,
            "sourceIncarnation": incarnation,
        });
        if let Value::Object(fields) = &mut snapshot {
            fields.extend(crate::page_withdrawals::snapshot_withdrawals(
                &*read,
                &page.source_id,
                &page.slug,
                scope.exclude_private.is_some(),
            )?);
            add_body_generation(&*read, &page, fields)?;
        }
        Ok(Some(snapshot))
    }

    /// `putPage(slug, page, opts)`: the stored `Page`.
    pub fn put_page(
        &self,
        slug: &str,
        input: &PageInput,
        options: &PutPageOptions,
    ) -> Result<Value> {
        self.write(|tx| Ok(put_page_in(tx, &*self.env, slug, input, options)?.to_page()))
    }

    /// `listPages(filters)`. Sorted by `updated_at` with no type, tag or slug filter it walks the
    /// updated-order lookup (`keyed_index.rs`); otherwise it scans every page.
    pub fn list_pages(&self, filters: &PageFilters) -> Result<Vec<Value>> {
        let limit = filters.limit.filter(|l| *l > 0).unwrap_or(100);
        let offset = filters.offset.unwrap_or(0);
        let after = match &filters.updated_after_keyset {
            Some(k) => Some((
                parse_date(&k.updated_at, "updatedAfterKeyset.updatedAt")?,
                Some(k.slug.clone()),
            )),
            None => filters
                .updated_after
                .as_deref()
                .map(|d| parse_date(d, "updated_after"))
                .transpose()?
                .map(|t| (t, None)),
        };
        let sources: Option<BTreeSet<&str>> = match (&filters.source_ids, &filters.source_id) {
            (Some(ids), _) if !ids.is_empty() => Some(ids.iter().map(String::as_str).collect()),
            (_, Some(id)) if !id.is_empty() => Some(BTreeSet::from([id.as_str()])),
            _ => None,
        };
        let excluded: Vec<&str> = filters
            .exclude_slug_prefixes
            .iter()
            .flatten()
            .map(String::as_str)
            .filter(|p| !p.is_empty())
            .collect();
        // One snapshot serves the page scan and the family columns.
        let read = self.read()?;
        let matches = |p: &PageRecord| -> Result<bool> {
            Ok((filters.include_deleted || p.deleted_at_us.is_none())
                && filters.page_type.as_ref().is_none_or(|t| &p.page_type == t)
                && filters.tag.as_ref().is_none_or(|t| p.tags.contains(t))
                && sources
                    .as_ref()
                    .is_none_or(|s| s.contains(p.source_id.as_str()))
                && filters
                    .slug_prefix
                    .as_ref()
                    .is_none_or(|x| p.slug.starts_with(x.as_str()))
                && !excluded
                    .iter()
                    .any(|x| crate::search::slug_matches_hard_exclude(&p.slug, x))
                && filters
                    .slug_after
                    .as_ref()
                    .is_none_or(|x| p.slug.as_str() > x.as_str())
                && match &after {
                    None => true,
                    Some((ts, None)) => p.updated_at_us > *ts,
                    Some((ts, Some(slug))) => {
                        p.updated_at_us > *ts
                            || (p.updated_at_us == *ts && p.slug.as_str() > slug.as_str())
                    }
                }
                && !page_marked(&*read, p.id)?
                && match &filters.exclude_private {
                    Some(policy) => !page_hidden(&*read, p, policy)?,
                    None => true,
                })
        };
        // Sorted by updated_at with no type, tag or slug filter: walk the updated-order lookup
        // (`keyed_index.rs`) and stop at offset + limit kept rows, the same rows in the same order.
        let newest_first = !matches!(
            filters.sort.as_deref(),
            Some("updated_asc" | "created_desc" | "slug")
        );
        let by_updated = newest_first || filters.sort.as_deref() == Some("updated_asc");
        // Under the test switch (`keyed_index::FULL_SCAN`) the walk is skipped entirely, so the
        // comparison tests check it against this member's own scan, sort and slice below.
        if by_updated
            && !crate::keyed_index::full_scan()
            && filters.page_type.is_none()
            && filters.tag.is_none()
            && filters.slug_prefix.is_none()
            && excluded.is_empty()
            && filters.slug_after.is_none()
        {
            let want = offset.saturating_add(limit);
            let floor = after.as_ref().map(|(ts, _)| *ts);
            let mut kept: Vec<PageRecord> = Vec::new();
            if want > 0 {
                crate::keyed_index::walk_pages_by_updated(
                    &*read,
                    newest_first,
                    if newest_first { None } else { floor },
                    &mut |page| {
                        // Newest first, every later page is older still: past the floor nothing matches.
                        if newest_first && floor.is_some_and(|ts| page.updated_at_us < ts) {
                            return Ok(false);
                        }
                        if !matches(&page)? {
                            return Ok(true);
                        }
                        kept.push(page);
                        Ok(kept.len() < want)
                    },
                )?;
            }
            return kept
                .iter()
                .skip(offset)
                .take(limit)
                .map(|page| page.to_page_with_columns(&*read))
                .collect();
        }
        let mut pages = Vec::new();
        for page in all_pages(&*read)? {
            if matches(&page)? {
                pages.push(page);
            }
        }
        match filters.sort.as_deref() {
            Some("updated_asc") => pages.sort_by(cmp_updated),
            Some("created_desc") => pages.sort_by(|a, b| {
                b.created_at_us
                    .cmp(&a.created_at_us)
                    .then_with(|| b.id.cmp(&a.id))
            }),
            Some("slug") => pages.sort_by(|a, b| {
                a.slug
                    .cmp(&b.slug)
                    .then_with(|| a.source_id.cmp(&b.source_id))
                    .then_with(|| a.id.cmp(&b.id))
            }),
            _ => pages.sort_by(|a, b| cmp_updated(b, a)),
        }
        pages
            .iter()
            .skip(offset)
            .take(limit)
            .map(|page| page.to_page_with_columns(&*read))
            .collect()
    }

    /// Number of live pages, optionally in one source.
    pub fn count_pages(&self, source_id: Option<&str>) -> Result<u64> {
        Ok(all_pages(&*self.read()?)?
            .iter()
            .filter(|p| p.deleted_at_us.is_none() && source_id.is_none_or(|s| p.source_id == s))
            .count() as u64)
    }

    /// `lockPageKeys(keys)`: one process owns the brain, and each store call is one transaction
    /// that serializes with every other one it conflicts with (`occ_kv`), so every key a call
    /// touches is already held for that call. The store has no transaction that spans calls, so
    /// there is nothing more to hold. The call checks that the keys are well formed.
    pub fn lock_page_keys(&self, keys: &[PageKey]) -> Result<()> {
        for key in keys {
            validate_slug(&key.slug)?;
            if key.source_id.is_empty() || key.source_id.contains('\0') {
                return Err(StoreError::invalid("a page key needs a sourceId"));
            }
        }
        Ok(())
    }

    /// `resolveSlugs(partial, opts)`: the live slug equal to `partial` when one exists, as PGLite
    /// answers first. Otherwise the fuzzy half: up to five slugs of live pages whose title is
    /// trigram-similar to `partial` (`title % partial`) or whose slug contains it
    /// (`slug ILIKE '%partial%'`), best `similarity(title, partial)` first, then slug, then source
    /// id, both in byte order (`COLLATE "C"`). Both halves keep to the source scope and hide what
    /// `excludePrivate` hides. A slug held by pages of two sources is listed once per page.
    pub fn resolve_slugs(&self, partial: &str, scope: &ReadScope) -> Result<Vec<String>> {
        let read = self.read()?;
        let sources: Option<BTreeSet<String>> = match (&scope.source_ids, &scope.source_id) {
            (Some(ids), _) if !ids.is_empty() => Some(ids.iter().cloned().collect()),
            (_, Some(id)) if !id.is_empty() => Some(BTreeSet::from([id.clone()])),
            _ => None,
        };
        let pattern = format!("%{partial}%");
        let mut fuzzy: Vec<(f32, String, String)> = Vec::new();
        for page in all_pages(&*read)? {
            if page.deleted_at_us.is_some()
                || sources
                    .as_ref()
                    .is_some_and(|s| !s.contains(&page.source_id))
            {
                continue;
            }
            let exact = page.slug == partial;
            let sim = trgm_similarity(&page.title, partial);
            // `title % partial` compares the f32 score, widened, with the f64 threshold.
            let similar = f64::from(sim) >= TRGM_SIMILARITY_THRESHOLD;
            if !(exact || similar || sql_ilike(&page.slug, &pattern))
                || page_marked(&*read, page.id)?
            {
                continue;
            }
            if let Some(policy) = &scope.exclude_private
                && page_hidden(&*read, &page, policy)?
            {
                continue;
            }
            if exact {
                return Ok(vec![page.slug]);
            }
            fuzzy.push((sim, page.slug, page.source_id));
        }
        fuzzy.sort_by(|a, b| {
            b.0.total_cmp(&a.0)
                .then_with(|| a.1.cmp(&b.1))
                .then_with(|| a.2.cmp(&b.2))
        });
        Ok(fuzzy.into_iter().take(5).map(|(_, slug, _)| slug).collect())
    }

    /// `softDeletePage`: hides the page. `None` when no live page matches. With no `source_id` it
    /// hides the slug in every source, in one transaction, as PGLite's `UPDATE ... WHERE slug = $1`
    /// does. The slug is matched as written (stored slugs are lower case, so `Notes/A` matches
    /// nothing), as PGLite matches it.
    pub fn soft_delete_page(&self, slug: &str, source_id: Option<&str>) -> Result<Option<String>> {
        self.write(|tx| {
            let sources = scope_sources(&*tx, &source_id.map(String::from), &None)?;
            let now = self.env.now_micros();
            let mut hidden = None;
            for id in sources {
                if let Some(mut page) = read_page(&*tx, &id, slug)?
                    && page.deleted_at_us.is_none()
                {
                    page.deleted_at_us = Some(now);
                    tag_change(tx, &*self.env, &mut page)?;
                    // The page enters a fact purge's derivation sweep's scope: the sweep checks it again before it ends.
                    crate::page_body::derivation_sweep::note_scope_entry(
                        tx,
                        &page.source_id,
                        page.id,
                    )?;
                    hidden.get_or_insert(page.slug);
                }
            }
            Ok(hidden)
        })
    }

    /// `restorePage`: brings a soft-deleted page back; with no `source_id`, in every source. False
    /// when none matches. The slug is matched as written, as in `soft_delete_page`.
    pub fn restore_page(&self, slug: &str, source_id: Option<&str>) -> Result<bool> {
        self.write(|tx| {
            let sources = scope_sources(&*tx, &source_id.map(String::from), &None)?;
            let now = self.env.now_micros();
            let mut tombstones = Vec::new();
            for id in sources {
                if let Some(page) = read_page(&*tx, &id, slug)?
                    && page.deleted_at_us.is_some()
                {
                    tombstones.push(page);
                }
            }
            // `assertRevivalUnclaimed`: every page checked, in source order, before any revives.
            tombstones.sort_by(|a, b| a.source_id.cmp(&b.source_id));
            for page in &tombstones {
                assert_origin_unclaimed(&*tx, &page.source_id, &page.slug, Some(page), None)?;
            }
            let mut restored = false;
            for mut page in tombstones {
                page.deleted_at_us = None;
                page.updated_at_us = now;
                tag_change(tx, &*self.env, &mut page)?;
                restored = true;
            }
            Ok(restored)
        })
    }

    /// `deletePage`: removes the page row for good, with its versions. Only the one source named
    /// (`default` when none is), as PGLite's hard delete does; the slug is matched as written.
    pub fn delete_page(&self, slug: &str, source_id: Option<&str>) -> Result<()> {
        self.write(|tx| {
            let source = source_id.unwrap_or(DEFAULT_SOURCE);
            if let Some(page) = read_page(&*tx, source, slug)? {
                remove_page(tx, &page)?;
            }
            Ok(())
        })
    }

    /// `deletePage(slug, { sourceId, ifUnchanged })`: `delete_page`, but the row goes only while it still holds the
    /// revision the caller read, as `knowledge_revision::text = $revision` does; with no revision, only a row whose
    /// revision is null and whose content hash equals `content_hash`. A page here always has a revision, so a null
    /// revision matches no row. A page that changed (or is gone) stays untouched.
    pub fn delete_page_if_unchanged(
        &self,
        slug: &str,
        source_id: Option<&str>,
        revision: Option<&str>,
        _content_hash: Option<&str>,
    ) -> Result<()> {
        self.write(|tx| {
            let source = source_id.unwrap_or(DEFAULT_SOURCE);
            if let Some(page) = read_page(&*tx, source, slug)?
                && revision.is_some_and(|r| page.knowledge_revision == r)
            {
                remove_page(tx, &page)?;
            }
            Ok(())
        })
    }

    /// `getTags(slug, opts)`, sorted. A page the `exclude_private` page policy hides has no tags.
    pub fn get_tags(&self, slug: &str, scope: &ReadScope) -> Result<Vec<String>> {
        let read = self.read()?;
        let page = find_in_scope(
            &*read,
            &slug.to_lowercase(),
            &scope.source_id,
            &scope.source_ids,
            true,
        )?;
        let page = match (page, &scope.exclude_private) {
            (Some(page), Some(policy)) if page_hidden(&*read, &page, policy)? => None,
            (page, _) => page,
        };
        let mut tags = page.map(|p| p.tags).unwrap_or_default();
        tags.sort();
        Ok(tags)
    }

    /// `getTags(slug, { sourceId?, sourceIds?, liveOnly?, excludePrivate? })`, sorted: no tags for
    /// a page `liveOnly` or the page policy drops.
    pub fn get_tags_query(&self, slug: &str, query: &TagsQuery) -> Result<Vec<String>> {
        let read = self.read()?;
        let slug = slug.to_lowercase();
        let mut tags = BTreeSet::new();
        let sources: Vec<&str> = match &query.source_ids {
            Some(ids) if !ids.is_empty() => ids.iter().map(String::as_str).collect(),
            _ => vec![query.source_id.as_deref().unwrap_or(DEFAULT_SOURCE)],
        };
        for source in sources {
            let Some(page) = read_page(&*read, source, &slug)? else {
                continue;
            };
            if query.live_only && (page.deleted_at_us.is_some() || page_marked(&*read, page.id)?) {
                continue;
            }
            if let Some(policy) = &query.exclude_private
                && crate::facts::page_hidden(&*read, &page, policy)?
            {
                continue;
            }
            tags.extend(page.tags);
        }
        Ok(tags.into_iter().collect())
    }

    /// `addTag`: `page_not_found` when the page does not exist. An explicit add claims the tag
    /// (`added`); a `frontmatter` add claims a new tag and adopts only an unclaimed one. A tag the
    /// page has keeps the page revision.
    pub fn add_tag(&self, slug: &str, tag: &str, source_id: Option<&str>) -> Result<()> {
        self.add_tag_claimed(slug, tag, source_id, false)
    }

    /// `addTag(slug, tag, { sourceId?, tagSource? })`: `add_tag` with the claim `tagSource` names.
    pub fn add_tag_claimed(
        &self,
        slug: &str,
        tag: &str,
        source_id: Option<&str>,
        frontmatter: bool,
    ) -> Result<()> {
        self.write(|tx| {
            let source = source_id.unwrap_or(DEFAULT_SOURCE);
            let Some(mut page) = read_page(&*tx, source, &slug.to_lowercase())? else {
                return Err(StoreError::new(
                    PAGE_NOT_FOUND,
                    format!("addTag failed: page \"{slug}\" (source={source}) not found"),
                ));
            };
            claim_tags(tx, &*self.env, &mut page, [tag], frontmatter)
        })
    }

    /// `addPageTagsById(pageId, tags, { tagSource? })`: `add_tag_claimed` for many tags of one
    /// page named by id. No tags change nothing; `page_not_found` when no page has the id (PGLite
    /// refuses the insert on its foreign key).
    pub fn add_page_tags_by_id(
        &self,
        page_id: u64,
        tags: &[String],
        frontmatter: bool,
    ) -> Result<()> {
        if tags.is_empty() {
            return Ok(());
        }
        self.write(|tx| {
            let Some(mut page) = read_page_by_id(&*tx, page_id)? else {
                return Err(StoreError::new(
                    PAGE_NOT_FOUND,
                    format!("addPageTagsById failed: no page has id {page_id}"),
                ));
            };
            claim_tags(
                tx,
                &*self.env,
                &mut page,
                tags.iter().map(String::as_str),
                frontmatter,
            )
        })
    }

    /// `pruneFrontmatterTags(slug, keep, { sourceId? })`: removes the page's `frontmatter` tags
    /// that are not in `keep`; explicitly added and unclaimed tags stay. No error when the page is
    /// absent.
    pub fn prune_frontmatter_tags(
        &self,
        slug: &str,
        keep: &[String],
        source_id: Option<&str>,
    ) -> Result<()> {
        self.write(|tx| {
            let source = source_id.unwrap_or(DEFAULT_SOURCE);
            let Some(mut page) = read_page(&*tx, source, &slug.to_lowercase())? else {
                return Ok(());
            };
            let pruned: Vec<String> = page
                .tags
                .iter()
                .filter(|t| {
                    page.tag_sources.get(*t).map(String::as_str) == Some(TAG_FRONTMATTER)
                        && !keep.contains(t)
                })
                .cloned()
                .collect();
            if pruned.is_empty() {
                return Ok(());
            }
            page.tags.retain(|t| !pruned.contains(t));
            for tag in &pruned {
                page.tag_sources.remove(tag);
            }
            tag_change(tx, &*self.env, &mut page)
        })
    }

    /// `removeTag`: no error when the page or the tag is absent.
    pub fn remove_tag(&self, slug: &str, tag: &str, source_id: Option<&str>) -> Result<()> {
        self.write(|tx| {
            let source = source_id.unwrap_or(DEFAULT_SOURCE);
            if let Some(mut page) = read_page(&*tx, source, &slug.to_lowercase())?
                && page.tags.iter().any(|t| t == tag)
            {
                page.tags.retain(|t| t != tag);
                page.tag_sources.remove(tag);
                tag_change(tx, &*self.env, &mut page)?;
            }
            Ok(())
        })
    }

    /// `createVersion(slug, {sourceId})`: snapshots the page as it is. A segmented page's snapshot
    /// references its live body generation (`snapshot_in`), as PGLite's `insertSegmentedVersion`
    /// does, which pins that generation's manifest rows against the segment sweep.
    pub fn create_version(&self, slug: &str, source_id: Option<&str>) -> Result<Value> {
        self.create_version_with(slug, source_id, None)
    }

    /// `createVersion(slug, { sourceId, reason })`: as `create_version`, with the snapshot's change
    /// reason (`page_versions.change_reason`) when one is given.
    pub fn create_version_with(
        &self,
        slug: &str,
        source_id: Option<&str>,
        reason: Option<&str>,
    ) -> Result<Value> {
        self.create_version_opts(
            slug,
            &CreateVersionOptions {
                source_id: source_id.map(str::to_owned),
                reason: reason.map(str::to_owned),
                history_gap: None,
                reason_source: None,
                preimage: None,
            },
        )
    }

    /// `createVersion(slug, { sourceId, reason, historyGap })`: as `create_version_with`; with
    /// `historyGap` the page first records `version_history_gap_at`, as PGLite's
    /// `createPageVersion` does before it inserts.
    pub fn create_version_opts(&self, slug: &str, options: &CreateVersionOptions) -> Result<Value> {
        // Postgres refuses a NUL byte in text, so neither the tombstone read nor the insert takes one.
        let from = options.reason_source.as_ref();
        crate::links::no_nul(
            "createVersion",
            &[
                ("reason", options.reason.as_deref().unwrap_or("")),
                (
                    "reasonSource.commit",
                    from.map_or("", |f| f.commit.as_str()),
                ),
                ("reasonSource.path", from.map_or("", |f| f.path.as_str())),
            ],
        )?;
        self.write(|tx| {
            let source = options.source_id.as_deref().unwrap_or(DEFAULT_SOURCE);
            let Some(page) = read_page(&*tx, source, &slug.to_lowercase())? else {
                return Err(StoreError::new(
                    PAGE_NOT_FOUND,
                    format!("createVersion failed: page \"{slug}\" (source={source}) not found"),
                ));
            };
            // `stampableReason`: a non-empty reason whose (commit, path) a purge tombstoned is
            // dropped. The tombstone is read in this write, so a purge commits wholly before or after.
            let reason = match (options.reason.as_deref(), from) {
                (Some(reason), Some(from)) if !reason.is_empty() => {
                    (!crate::reason_tombstones::tombstoned(&*tx, source, &from.commit, &from.path)?)
                        .then_some(reason)
                }
                (reason, _) => reason,
            };
            if options.history_gap == Some(true) {
                crate::version_prune::record_history_gap(tx, &*self.env, page.id)?;
            }
            let page = match &options.preimage {
                Some(preimage) => {
                    let segmented = crate::page_body::segmented_reference(&*tx, page.id)?.is_some();
                    preimage.applied(&page, segmented)
                }
                None => page,
            };
            // A caller's preimage keeps its tags in the order given, as PGLite's insert does; a page
            // read sorts them.
            let mut row = snapshot_in_with(tx, &*self.env, &page, options.preimage.is_none())?;
            // A segmented prune can delete the snapshot it follows; a reason never brings it back.
            let key = keys::version(page.id, row.id);
            if let Some(reason) = reason
                && tx.get(&key)?.is_some()
            {
                row.change_reason = Some(reason.to_owned());
                put_origin_record(tx, &key, &row, row.write_origin.as_ref())?;
            }
            Ok(row.to_created_json())
        })
    }

    /// `getVersions(slug, opts)`, newest first; under `excludePrivate`, only the versions the page
    /// and version policies keep, each with its reason only when its successor does not withhold it.
    pub fn get_versions(&self, slug: &str, options: &VersionsOptions) -> Result<Vec<Value>> {
        let read = self.read()?;
        let slug = slug.to_lowercase();
        let include_body = options.include_body.unwrap_or(true);
        let mut rows: Vec<(VersionRecord, Option<String>)> = Vec::new();
        let sources = scope_sources(&*read, &options.source_id, &options.source_ids)?;
        for id in sources {
            if let Some(page) = read_page(&*read, &id, &slug)? {
                let policy = options.exclude_private.as_ref();
                if let Some(policy) = policy
                    && page_hidden(&*read, &page, policy)?
                {
                    continue;
                }
                // `rederiveHiddenSql('pages', 'p')`: a page a purge marked in `needs_rederive`
                // shows no saved version until it is derived again.
                if crate::generations::needs_rederive::is_marked(&*read, "pages", page.id)? {
                    continue;
                }
                // A row that does not parse is kept as `None` in key (id) order: it is never listed,
                // and as a successor it counts as withholding, so the version before it shows no
                // reason (fail closed) instead of taking the next readable row as its successor.
                // The labelled-only conjunct of a version asks its live page once, however many versions it has.
                let live_labelled = match policy {
                    Some(policy) => crate::facts::live_labelled(&*read, &page, policy)?,
                    None => None,
                };
                let mut versions: Vec<Option<VersionRecord>> = Vec::new();
                scan_prefix(
                    &*read,
                    &keys::version_prefix(page.id),
                    false,
                    &mut |_, v| {
                        versions.push(serde_json::from_slice::<VersionRecord>(v).ok());
                        true
                    },
                )?;
                // A policy reader sees a version's reason only when its successor (the next
                // version over every version of the page, never only the visible ones; the live
                // page, which the page check above covers, for the newest) does not withhold it,
                // and no prune deleted that successor (`replacedBecauseSql`).
                let reasons: Vec<Option<String>> = versions
                    .iter()
                    .enumerate()
                    .map(|(i, row)| {
                        let row = row.as_ref()?;
                        let withheld = policy.is_some_and(|policy| {
                            row.successor_pruned
                                || versions.get(i + 1).is_some_and(|next| {
                                    next.as_ref().is_none_or(|next| {
                                        crate::facts::successor_withholds_reason(
                                            &next.page_type,
                                            &next.frontmatter,
                                            policy,
                                            live_labelled,
                                        )
                                    })
                                })
                        });
                        if withheld {
                            None
                        } else {
                            row.change_reason.clone()
                        }
                    })
                    .collect();
                for (row, reason) in versions.into_iter().zip(reasons) {
                    let Some(row) = row else { continue };
                    if !policy.is_some_and(|policy| {
                        crate::facts::caller_version_hidden(
                            &page,
                            &row.page_type,
                            &row.frontmatter,
                            policy,
                            live_labelled,
                        )
                    }) {
                        rows.push((row, reason));
                    }
                }
            }
        }
        rows.sort_by_key(|(a, _)| std::cmp::Reverse(a.id));
        if let Some(limit) = options.limit {
            rows.truncate(limit);
        }
        Ok(rows
            .iter()
            .map(|(r, reason)| {
                let mut v = r.to_json(include_body);
                // `replacedBecauseSql`: the stored reason for a trusted read, the successor-checked
                // one for a policy reader.
                v["replaced_because"] = json!(reason);
                v
            })
            .collect())
    }

    /// `readPageVersionRow(versionId, pageId)`: the whole row of version `versionId` of page `pageId`
    /// (`SELECT * FROM page_versions WHERE id = $1 AND page_id = $2`, the row `createVersion`
    /// returns), or null.
    pub fn read_page_version_row(&self, version_id: i64, page_id: i64) -> Result<Value> {
        let (Ok(version_id), Ok(page_id)) = (u64::try_from(version_id), u64::try_from(page_id))
        else {
            return Ok(Value::Null);
        };
        let read = self.read()?;
        let mut found = None;
        scan_prefix(
            &*read,
            &keys::version_prefix(page_id),
            false,
            &mut |_, v| match serde_json::from_slice::<VersionRecord>(v) {
                Ok(row) if row.id == version_id => {
                    found = Some(row);
                    false
                }
                _ => true,
            },
        )?;
        Ok(found.map_or(Value::Null, |row| row.to_created_json()))
    }

    /// `readLatestVersionId(pageId)`: the page's newest version id, or none when it keeps no
    /// version (`SELECT max(id) FROM page_versions WHERE page_id = $1`).
    pub fn read_latest_version_id(&self, page_id: i64) -> Result<Option<u64>> {
        let Ok(page_id) = u64::try_from(page_id) else {
            return Ok(None);
        };
        let read = self.read()?;
        Ok(versions_of(&*read, page_id)?.iter().map(|v| v.id).max())
    }

    /// `pruneHoldingPageVersions(pageId)`: the holding-page version cap the fence fact append
    /// runs after its snapshot (`version_prune::prune_holding`); answers how many versions it
    /// deleted, 0 for an unknown page.
    pub fn prune_holding_page_versions(&self, page_id: i64) -> Result<u64> {
        let Ok(page_id) = u64::try_from(page_id) else {
            return Ok(0);
        };
        self.write(|tx| crate::version_prune::prune_holding(tx, &*self.env, page_id))
    }

    /// `pruneInlineVersionsById(page, versionIds)` (#9737, `gbrain pages prune-history`): deletes exactly the inline
    /// versions the approved plan named, marks the history it cut and answers how many it deleted
    /// (`version_prune::prune_inline_by_id`).
    pub fn prune_inline_versions_by_id(&self, spec: &PruneByIdSpec) -> Result<u64> {
        self.write(|tx| crate::version_prune::prune_inline_by_id(tx, &*self.env, spec))
    }

    /// `readLatestVersionIdAtTier(pageId, tier)`: the page's newest version whose snapshot tier is
    /// `tier`, or none (`SELECT id FROM page_versions WHERE page_id = $1 AND trust_tier = $2 ORDER BY
    /// id DESC LIMIT 1`). A version keeps the page's tier as `trust::stamp` stored it, where no tier
    /// is `unknown` as PGLite's column default reads; a NUL in the tier is refused as text refuses it.
    pub fn read_latest_version_id_at_tier(&self, page_id: i64, tier: &str) -> Result<Option<u64>> {
        crate::links::no_nul("readLatestVersionIdAtTier", &[("tier", tier)])?;
        let Ok(page_id) = u64::try_from(page_id) else {
            return Ok(None);
        };
        let read = self.read()?;
        Ok(versions_of(&*read, page_id)?
            .iter()
            .filter(|v| crate::trust::TrustTier::stored(v.trust_tier.as_deref()).as_str() == tier)
            .map(|v| v.id)
            .max())
    }

    /// `stampVersionChangeReason({ pageId, afterVersionId, reason })`: sets the reason on every
    /// version of the page with an id over `afterVersionId` (the snapshots one write archived), and
    /// answers how many it set.
    pub fn stamp_version_change_reason(&self, q: &VersionReasonStamp) -> Result<u64> {
        crate::links::no_nul("stampVersionChangeReason", &[("reason", &q.reason)])?;
        self.write(|tx| {
            let Ok(page_id) = u64::try_from(q.page_id) else {
                return Ok(0);
            };
            let mut stamped = 0;
            for mut row in versions_of(&*tx, page_id)? {
                if i64::try_from(row.id).is_ok_and(|id| id > q.after_version_id) {
                    row.change_reason = Some(q.reason.clone());
                    let key = keys::version(page_id, row.id);
                    put_origin_record(tx, &key, &row, row.write_origin.as_ref())?;
                    stamped += 1;
                }
            }
            Ok(stamped)
        })
    }

    /// `restorePageTrust({ pageId, trustTier, writeOrigin })`: a fence append sets its page's tier
    /// and origin back after the page write (`src/core/trust/fence-append.ts` withPageTierKept).
    /// `writeOrigin` is JSON text or null. A tier that is not a trust tier is refused.
    pub fn restore_page_trust(&self, q: &PageTrustRestore) -> Result<()> {
        const OP: &str = "restorePageTrust";
        let Some(tier) = crate::trust::TrustTier::parse(&q.trust_tier) else {
            return Err(StoreError::invalid(format!(
                "{OP}: {:?} is not a trust tier",
                q.trust_tier
            )));
        };
        let origin = match q.write_origin.as_deref() {
            None => None,
            Some(text) => {
                crate::links::no_nul(OP, &[("writeOrigin", text)])?;
                Some(crate::jsonb::plain::from_origin_str(text).map_err(|e| {
                    StoreError::invalid(format!("{OP}: writeOrigin is not JSON text: {e}"))
                })?)
            }
        };
        self.write(|tx| {
            let Ok(id) = u64::try_from(q.page_id) else {
                return Ok(());
            };
            restore_page_trust_in(tx, id, tier, origin.clone())
        })
    }
}

/// `restorePageTrust`'s argument: the page and the tier and origin (JSON text) to set back.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageTrustRestore {
    pub page_id: i64,
    pub trust_tier: String,
    pub write_origin: Option<String>,
}

/// The (commit, path) a version's reason came from (`VersionHistory.reasonSource`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReasonSource {
    pub commit: String,
    pub path: String,
}

/// `createVersion`'s options: the page's source, the snapshot's change reason, the (commit, path)
/// that reason came from and the history gap.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CreateVersionOptions {
    pub source_id: Option<String>,
    pub reason: Option<String>,
    /// Drop `reason` when a purge tombstoned this (commit, path) for the source (`stampableReason`).
    pub reason_source: Option<ReasonSource>,
    /// Record that the page lost history (`version_history_gap_at`) before the snapshot.
    pub history_gap: Option<bool>,
    /// The caller's own read of the page (`createPageVersion`'s `preimage`), versioned as read.
    pub preimage: Option<VersionPreimage>,
}

/// The fields of a page read (`PageSnapshot`) that `createPageVersion` versions instead of the
/// stored page: a fact purge reads the page, then versions it after its generation flip. A
/// segmented page keeps the stored body reference (its live generation, bytes and hash), as
/// `insertSegmentedVersion` reads them from the page row; an inline page takes the read body too.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct VersionPreimage {
    pub revision: String,
    pub title: String,
    #[serde(rename = "type")]
    pub page_type: String,
    #[serde(deserialize_with = "crate::jsonb::de_map")]
    pub frontmatter: Map<String, Value>,
    pub tags: Vec<String>,
    pub compiled_truth: Option<String>,
    pub timeline: Option<String>,
    pub source_path: Option<String>,
    pub deleted: bool,
}

impl VersionPreimage {
    /// `page` as the preimage read it; the body columns only when the page is not segmented.
    fn applied(&self, page: &PageRecord, segmented: bool) -> PageRecord {
        let mut out = page.clone();
        out.title = self.title.clone();
        out.page_type = self.page_type.clone();
        out.frontmatter = self.frontmatter.clone().into();
        out.tags = self.tags.clone();
        out.source_path = self.source_path.clone();
        // The snapshot's writer is the stored revision's only when the read is that revision, as the
        // attribution trigger copies `write_*` only then: a stale read keeps them NULL. The revision
        // is a uuid, so any spelling of the stored one is the stored one, and it is kept lower-case,
        // as the `::uuid` cast stores it.
        let revision = self.revision.to_ascii_lowercase();
        if revision != page.knowledge_revision.to_ascii_lowercase() {
            out.revision_receipt = RevisionReceipt::default();
        }
        out.knowledge_revision = revision;
        out.deleted_at_us = match (self.deleted, page.deleted_at_us) {
            (false, _) => None,
            (true, Some(at)) => Some(at),
            (true, None) => Some(0),
        };
        if !segmented {
            out.compiled_truth = PageText(self.compiled_truth.clone());
            out.timeline = PageText(self.timeline.clone());
        }
        out
    }
}

/// `stampVersionChangeReason`'s argument.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionReasonStamp {
    pub page_id: i64,
    /// Versions with an id over this one take the reason.
    pub after_version_id: i64,
    pub reason: String,
}

/// `pruneInlineVersionsById`'s page argument and the versions it names (`src/core/engine-sql/version-prune.ts`, #9737).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PruneByIdSpec {
    pub page_id: i64,
    pub source_id: String,
    pub slug: String,
    /// The type a `--type` plan selected; `None` is no type fence.
    #[serde(default, rename = "type")]
    pub page_type: Option<String>,
    /// Also spare the page's newest `keep` versions (of any storage); `None` spares none.
    #[serde(default)]
    pub keep: Option<i64>,
    pub version_ids: Vec<i64>,
}

/// The version records of one page, in id order.
pub(crate) fn versions_of(read: &dyn KvRead, page_id: u64) -> Result<Vec<VersionRecord>> {
    let mut out = Vec::new();
    let mut failure = None;
    scan_prefix(read, &keys::version_prefix(page_id), false, &mut |_, v| {
        match serde_json::from_slice::<VersionRecord>(v) {
            Ok(row) => out.push(row),
            Err(e) => failure = Some(StoreError::from(e)),
        }
        failure.is_none()
    })?;
    failure.map_or(Ok(out), Err)
}

/// The body generations the page's segmented snapshots reference (`page_versions.body_generation`):
/// each keeps its generation's manifest rows from the segment sweep.
pub(crate) fn version_generations(read: &dyn KvRead, page_id: u64) -> Result<Vec<i64>> {
    let mut out = Vec::new();
    let mut failure = None;
    scan_prefix(read, &keys::version_prefix(page_id), false, &mut |_, v| {
        match serde_json::from_slice::<VersionRecord>(v) {
            Ok(row) => out.extend(row.body_generation),
            Err(e) => failure = Some(StoreError::from(e)),
        }
        failure.is_none()
    })?;
    failure.map_or(Ok(out), Err)
}

/// The `body_bytes` of the newest segmented snapshot of page `page_id` that references body
/// generation `generation` and records a size (`page_versions ... ORDER BY id DESC LIMIT 1`).
pub(crate) fn segmented_version_body_bytes(
    read: &dyn KvRead,
    page_id: u64,
    generation: i64,
) -> Result<Option<i64>> {
    let mut best: Option<(u64, i64)> = None;
    let mut failure = None;
    scan_prefix(read, &keys::version_prefix(page_id), false, &mut |_, v| {
        match serde_json::from_slice::<VersionRecord>(v) {
            Ok(row) => {
                if row.body_storage.as_deref() == Some("segmented")
                    && row.body_generation == Some(generation)
                    && let Some(bytes) = row.body_bytes
                    && best.is_none_or(|(id, _)| row.id > id)
                {
                    best = Some((row.id, bytes));
                }
            }
            Err(e) => failure = Some(StoreError::from(e)),
        }
        failure.is_none()
    })?;
    failure.map_or(Ok(best.map(|(_, bytes)| bytes)), Err)
}

/// Saves a version snapshot of `page` (PGLite's `createPageVersion` insert), then prunes the page's
/// history as PGLite does after the insert (`version_prune::prune_after_snapshot`), which can
/// rewrite the page record (`version_history_gap_at`): a caller that writes the page afterwards
/// reads it again first.
pub(crate) fn snapshot_in(
    tx: &mut dyn KvWrite,
    env: &dyn Env,
    page: &PageRecord,
) -> Result<VersionRecord> {
    snapshot_in_with(tx, env, page, true)
}

/// `snapshot_in` with the tags sorted (a page read) or kept in the given order (a caller's preimage).
fn snapshot_in_with(
    tx: &mut dyn KvWrite,
    env: &dyn Env,
    page: &PageRecord,
    sort_tags: bool,
) -> Result<VersionRecord> {
    let context = crate::write_trust::stamp_context::current()?;
    // `gbrain_stamp_version_attribution` casts the request on every row inserted into `page_versions`.
    context.attribution.refuse_request_not_uuid()?;
    let id = next_id(tx, NEXT_VERSION_ID)?;
    let mut tags = page.tags.clone();
    if sort_tags {
        tags.sort();
    }
    let segmented = crate::page_body::segmented_reference(&*tx, page.id)?;
    // `snapshot_version_trust`: the snapshot copies the page's stamped tier and origin. No store
    // caller supplies its own, so the backfill branch never applies.
    let (tier, write_origin) = crate::trust::snapshot_version(
        &context,
        crate::trust::TrustTier::stored(page.trust_tier.as_deref()),
        page.write_origin.as_ref(),
        None,
    );
    let row = VersionRecord {
        id,
        page_id: page.id,
        compiled_truth: page.compiled_truth.clone(),
        timeline: page.timeline.clone(),
        title: page.title.clone(),
        page_type: page.page_type.clone(),
        tags,
        // `createPageVersion` inserts `JSON.stringify` of the page it read, so a new version holds
        // the digits of the value (a double), not the page's kept Postgres digits.
        frontmatter: (*page.frontmatter).clone().into(),
        source_path: page.source_path.clone(),
        content_hash: page.content_hash.clone(),
        knowledge_revision: page.knowledge_revision.clone(),
        is_deleted: page.deleted_at_us.is_some(),
        snapshot_at_us: env.now_micros(),
        body_storage: segmented.map(|_| "segmented".to_string()),
        body_generation: segmented.map(|(generation, _)| generation),
        body_bytes: segmented.and_then(|(_, bytes)| bytes),
        trust_tier: (tier != crate::trust::TrustTier::Unknown).then(|| tier.as_str().to_owned()),
        write_origin,
        change_reason: None,
        successor_pruned: false,

        // `gbrain_stamp_version_attribution`: `page` is the snapshotted revision as stored.
        receipt: VersionReceipt::stamp(&page.revision_receipt)?,
    };
    let key = keys::version(page.id, id);
    put_origin_record(tx, &key, &row, row.write_origin.as_ref())?;
    // PGLite's `createPageVersion` prunes the page's history after it inserts, in the same write.
    crate::version_prune::prune_after_snapshot(tx, env, &row)?;
    Ok(row)
}

/// The shadow seed (`seed.rs`): stores `row`, a snapshot copied from another engine with its own
/// id and `snapshot_at`, where `snapshot_in` stores one. `false` when the page already holds that
/// version. The caller checked the page.
pub(crate) fn seed_version(tx: &mut dyn KvWrite, row: &VersionRecord) -> Result<bool> {
    let key = keys::version(row.page_id, row.id);
    if tx.get(&key)?.is_some() {
        return Ok(false);
    }
    put_origin_record(tx, &key, row, row.write_origin.as_ref())?;
    Ok(true)
}

// ---------------------------------------------------------------------------------------------
// Search timeline: the timeline text of the page keyword vector.
//
// PGLite's page `search_vector` is the title (weight A) plus
// `left(sanitizeRemoteBody(timeline), 65536)` (weight C), set when the page's chunks are sealed
// (`sealPageTextProjection`). The sanitizer is TypeScript only, so `sealChunks` sends its output
// with the seal (`UpsertChunksOptions::search_timeline`) and the store keeps it here, under
// `M page_search_timeline/<page id>`, with the `knowledge_revision` it was sealed at.
//
// - `search_timeline` reads it. The text describes the page's current text when its `revision`
//   equals the page's `text_projection_revision` (the seal that wrote it is the current seal).
// - A seal without the text (the store's own `putPage` index path) writes nothing.
// - Every write that sets the title or timeline deletes it (`forget_search_timeline`), as PGLite's
//   `trg_pages_search_vector` (BEFORE INSERT OR UPDATE OF title, timeline) puts the trigger form
//   back: `put_page_in` on every call, `write_page` when either value changed, and a family
//   whose PGLite SQL sets either column with an unchanged value calls it itself. Only a later
//   seal with the text writes the record again.
// - A hard page delete removes it (`remove_page`).

pub(crate) const SEARCH_TIMELINE: &str = "page_search_timeline";

/// Characters of the sanitized timeline the page keyword vector reads (`PAGE_TIMELINE_FTS_MAX_CHARS`).
pub(crate) const SEARCH_TIMELINE_MAX_CHARS: usize = 65_536;

/// The timeline text of a page's keyword vector, as the last seal that sent it left it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct SearchTimeline {
    /// The page's `knowledge_revision` at that seal.
    pub revision: String,
    /// `sanitizeRemoteBody(timeline)`, NUL removed, cut to `SEARCH_TIMELINE_MAX_CHARS` characters.
    pub timeline: String,
}

fn search_timeline_key(page_id: u64) -> Vec<u8> {
    keys::meta(&format!("{SEARCH_TIMELINE}/{page_id}"))
}

/// The search timeline of page `page_id`, or `None` when no seal sent one.
// The keyword family (`searchTitles`) is the first caller.
pub(crate) fn search_timeline(read: &dyn KvRead, page_id: u64) -> Result<Option<SearchTimeline>> {
    get_json(read, &search_timeline_key(page_id))
}

/// Records `timeline` (already sanitized by TypeScript) as the search timeline of page `page_id`
/// at `revision`, for a page titled `title`; refuses a vector past the tsvector size cap. Removes NUL (Postgres text holds none) and keeps the first
/// `SEARCH_TIMELINE_MAX_CHARS` characters, as `left(…, 65536)` does.
pub(crate) fn record_search_timeline(
    tx: &mut dyn KvWrite,
    page_id: u64,
    revision: &str,
    title: &str,
    timeline: &str,
) -> Result<()> {
    let timeline: String = timeline
        .chars()
        .filter(|c| *c != '\0')
        .take(SEARCH_TIMELINE_MAX_CHARS)
        .collect();
    // `pageSearchVectorSql` builds the vector in the seal's statement, and its error aborts the seal.
    crate::keyword::check_sealed_page_vector(title, &timeline)?;
    let record = SearchTimeline {
        revision: revision.to_owned(),
        timeline,
    };
    put_json(tx, &search_timeline_key(page_id), &record)
}

/// Deletes the search timeline of page `page_id`: the write sets the title or timeline, so PGLite's
/// search vector trigger replaces the sealed vector until the next seal.
pub(crate) fn forget_search_timeline(tx: &mut dyn KvWrite, page_id: u64) -> Result<()> {
    tx.delete(&search_timeline_key(page_id))
}

/// Deletes a page and everything that hangs off it.
pub(crate) fn remove_page(tx: &mut dyn KvWrite, page: &PageRecord) -> Result<()> {
    // Before its links go: the marks are what keeps a concept derived from an owner-only page owner-only (v322).
    crate::owner_only_marks::mark_before_delete(tx, page)?;
    let mut doomed = Vec::new();
    scan_prefix(&*tx, &keys::version_prefix(page.id), false, &mut |k, _| {
        doomed.push(k.to_vec());
        true
    })?;
    for key in doomed {
        tx.delete(&key)?;
    }
    clear_chunks(tx, page.id)?;
    forget_search_timeline(tx, page.id)?;
    crate::links::remove_page_links(tx, page.id)?;
    crate::timeline::remove_page_timeline(tx, page.id)?;
    crate::timeline_queries::remove_event_projections(tx, page.id)?;
    crate::cascade::remove_page_rows(tx, page)?;
    remove_page_record(tx, page)
}

/// A page's record, its index entries and its projection job.
fn remove_page_record(tx: &mut dyn KvWrite, page: &PageRecord) -> Result<()> {
    let stored = read_page_by_id(&*tx, page.id)?;
    let stored = stored.as_ref().unwrap_or(page);
    index_origin(tx, Some(stored), None)?;
    crate::page_index::reindex_page(tx, Some(stored), None)?;
    crate::page_projection::queue_page_projection(tx, Some(stored), None)?;
    tx.delete(&keys::page(&page.source_id, &page.slug))?;
    tx.delete(&keys::page_id(page.id))
}

/// The shadow follow (`seed/follow.rs`): removes what a page owns itself, so that a row of the same
/// id can be stored in its place: the record with its index entries and projection job, the sealed
/// search timeline, and the salience, extraction, contextual retrieval, embedding signature and
/// body column records. Everything that hangs off the page (versions, chunks, links, timeline
/// entries, takes, raw data, wanted links, the reconcile mark) stays readable.
pub(crate) fn remove_page_own_state(tx: &mut dyn KvWrite, page: &PageRecord) -> Result<()> {
    forget_search_timeline(tx, page.id)?;
    crate::extraction::remove_page_rows(tx, page)?;
    crate::aliases::remove_page_rows(tx, page)?;
    crate::page_body::clear_body_state(tx, page.id)?;
    crate::salience::remove_page_rows(tx, page)?;
    crate::embeddings::clear_page_signature(tx, page.id)?;
    remove_page_record(tx, page)
}

/// `retiredPageSql`: `canonical` is false or no, `superseded_by` or `merged_into` names a page, or
/// `status` contains the word alias, redirect or redirected. Lives beside `PageRecord`, its own
/// `pages` domain, so every domain reads one retirement definition (its old home,
/// `cli_reads::entities`, stays the CLI read's).
pub(crate) fn is_retired(p: &PageRecord) -> bool {
    let text = |key: &str| {
        p.frontmatter
            .get(key)
            .and_then(crate::jsonb::arrow_text)
            .unwrap_or_default()
    };
    let canonical = text("canonical").to_lowercase();
    canonical == "false"
        || canonical == "no"
        || !text("superseded_by").trim_matches(' ').is_empty()
        || !text("merged_into").trim_matches(' ').is_empty()
        || has_retired_status_word(&text("status").to_lowercase())
}

/// The regex `(^|[^a-z])(alias|redirect|redirected)([^a-z]|$)` on lowercased text.
fn has_retired_status_word(status: &str) -> bool {
    let bytes = status.as_bytes();
    let not_letter = |i: Option<&u8>| i.is_none_or(|b| !b.is_ascii_lowercase());
    ["alias", "redirect", "redirected"].iter().any(|word| {
        status.match_indices(word).any(|(at, _)| {
            let before = if at == 0 { None } else { bytes.get(at - 1) };
            not_letter(before) && not_letter(bytes.get(at + word.len()))
        })
    })
}

/// The chronicle backfill batch's page exclusions beyond liveness and retirement
/// (`readChronicleBackfillBatch`, `chronicle_reads`): `NOT (frontmatter ? 'quarantine')`, no
/// `needs_rederive` marker on the page, and no archived source row (`NOT EXISTS (... s.archived =
/// true)`: a missing source row excludes nothing). Lives beside `PageRecord` in its own `pages`
/// domain, which owns the rederive markers and the sources. `archived` caches each source's flag
/// for the batch.
pub(crate) fn backfill_eligible(
    read: &dyn KvRead,
    page: &PageRecord,
    archived: &mut std::collections::HashMap<String, bool>,
) -> Result<bool> {
    if page.frontmatter.contains_key("quarantine") || page_marked(read, page.id)? {
        return Ok(false);
    }
    let is_archived = match archived.get(&page.source_id) {
        Some(state) => *state,
        None => {
            let state = crate::sources::read_source(read, &page.source_id)?
                .is_some_and(|source| source.archived);
            archived.insert(page.source_id.clone(), state);
            state
        }
    };
    Ok(!is_archived)
}

#[cfg(test)]
mod deep_origin_rewrites;

#[cfg(test)]
mod tests {
    use super::*;

    /// A version whose successor row does not parse shows no reason under `excludePrivate`: the unreadable row is
    /// never listed, and the next readable row is not taken as the successor (fail closed).
    #[test]
    fn status_words_need_word_boundaries() {
        assert!(has_retired_status_word("alias"));
        assert!(has_retired_status_word("old-redirect"));
        assert!(has_retired_status_word("redirected to x"));
        assert!(has_retired_status_word("an alias2"));
        assert!(!has_retired_status_word("aliases"));
        assert!(!has_retired_status_word("redirector"));
        assert!(!has_retired_status_word("active"));
    }

    #[test]
    fn get_versions_withholds_the_reason_before_an_unreadable_successor() {
        let store = crate::test_support::store();
        let page = put(&store, "notes/history");
        for reason in ["made private: secret plan B", "opened again", "retitled"] {
            store
                .create_version_with("notes/history", None, Some(reason))
                .unwrap();
        }
        let read = store.read().unwrap();
        let ids: Vec<u64> = versions_of(&*read, page.id)
            .unwrap()
            .iter()
            .map(|v| v.id)
            .collect();
        drop(read);
        assert_eq!(ids.len(), 3);
        // The middle version's record stops parsing (an invalid field), as a damaged row would.
        store
            .write(|tx| tx.put(&keys::version(page.id, ids[1]), br#"{"id":"not a number"}"#))
            .unwrap();
        let reasons = |policy: Option<crate::facts::PrivacyPolicy>| -> Vec<(u64, Value)> {
            let opts = VersionsOptions {
                include_body: Some(false),
                exclude_private: policy,
                ..VersionsOptions::default()
            };
            let rows = store.get_versions("notes/history", &opts).unwrap();
            rows.iter()
                .map(|v| (v["id"].as_u64().unwrap(), v["replaced_because"].clone()))
                .collect()
        };
        let policy = crate::facts::PrivacyPolicy {
            entity_privacy: true,
            ..crate::facts::PrivacyPolicy::default()
        };
        assert_eq!(
            reasons(Some(policy)),
            vec![(ids[2], json!("retitled")), (ids[0], Value::Null)],
            "the unreadable row is not listed and its predecessor's reason is withheld"
        );
        // A trusted read (no policy) keeps the stored reasons of the rows it can read.
        assert_eq!(
            reasons(None),
            vec![
                (ids[2], json!("retitled")),
                (ids[0], json!("made private: secret plan B"))
            ]
        );
    }

    fn put(store: &Store, slug: &str) -> PageRecord {
        let input = PageInput {
            page_type: "note".into(),
            title: slug.into(),
            compiled_truth: "body".into(),
            ..PageInput::default()
        };
        store
            .put_page(slug, &input, &PutPageOptions::default())
            .unwrap();
        read_page(&*store.read().unwrap(), DEFAULT_SOURCE, slug)
            .unwrap()
            .unwrap()
    }

    #[test]
    fn origins_at_the_depth_limit_round_trip_through_pages_and_versions() {
        use crate::write_trust::{WRITE_ORIGIN, WRITE_TRUST_TIER};

        let store = crate::test_support::store();
        let names = [WRITE_TRUST_TIER.to_string(), WRITE_ORIGIN.to_string()];
        for key in ["origin", "$serde_json::private::RawValue"] {
            for depth in [126, 127, 128] {
                let text = format!(
                    r#"{{"{key}":{}0{}}}"#,
                    "[".repeat(depth - 1),
                    "]".repeat(depth - 1)
                );
                store
                    .apply_write_trust(&names, &["operator_curated".into(), text.clone()])
                    .unwrap();
                let slug = format!("notes/depth-{}-{depth}", key.len());
                let page = put(&store, &slug);
                store.clear_write_trust();
                assert_eq!(page.write_origin.unwrap().to_string(), text);
                let created = store.create_version(&slug, None).unwrap();
                assert_eq!(created["write_origin"].to_string(), text);
                let id = created["id"].as_u64().unwrap();
                let key = keys::version(page.id, id);
                let stored: VersionRecord =
                    get_json(&*store.read().unwrap(), &key).unwrap().unwrap();
                assert_eq!(stored.write_origin.unwrap().to_string(), text);
                let rows = store
                    .get_versions(&slug, &VersionsOptions::default())
                    .unwrap();
                assert_eq!(rows.len(), 1);
            }
        }
    }

    #[test]
    fn a_record_too_deep_is_refused_with_one_text_with_or_without_an_origin() {
        use crate::write_trust::{WRITE_ORIGIN, WRITE_TRUST_TIER};

        // Frontmatter 127 deep makes the page record 128 deep, past the limit even with an origin's room.
        let frontmatter: Map<String, Value> = serde_json::from_str(&format!(
            r#"{{"deep":{}0{}}}"#,
            "[".repeat(126),
            "]".repeat(126)
        ))
        .unwrap();
        let input = PageInput {
            page_type: "note".into(),
            title: "deep".into(),
            compiled_truth: "body".into(),
            frontmatter: Some(frontmatter),
            ..PageInput::default()
        };
        let store = crate::test_support::store();
        let names = [WRITE_TRUST_TIER.to_string(), WRITE_ORIGIN.to_string()];
        for origin in [None, Some(r#"{"source":"test"}"#)] {
            if let Some(origin) = origin {
                store
                    .apply_write_trust(&names, &["operator_curated".into(), origin.into()])
                    .unwrap();
            }
            let refused = store
                .put_page("notes/deep", &input, &PutPageOptions::default())
                .unwrap_err();
            store.clear_write_trust();
            assert_eq!(
                (refused.code, refused.message.as_str()),
                (
                    crate::error::INVALID_ARGUMENT,
                    "a value nested more than 127 levels deep (with the record around it) cannot be stored"
                ),
                "origin {origin:?}"
            );
            let kept = read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "notes/deep").unwrap();
            assert!(kept.is_none(), "origin {origin:?}");
        }
    }

    #[test]
    fn create_version_stamps_the_git_reason_and_marks_a_history_gap() {
        let store = crate::test_support::store();
        put(&store, "a");
        let reason = |reason: Option<&str>, history_gap: bool| CreateVersionOptions {
            source_id: None,
            reason: reason.map(str::to_owned),
            history_gap: Some(history_gap),
            reason_source: None,
            preimage: None,
        };
        let v1 = store
            .create_version_opts("a", &reason(Some("Fix the typo"), false))
            .unwrap();
        assert_eq!(v1["change_reason"], "Fix the typo");
        let gap = |store: &Store| {
            read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "a")
                .unwrap()
                .unwrap()
                .version_history_gap_at_us
        };
        assert_eq!(gap(&store), None);
        let v2 = store.create_version_opts("a", &reason(None, true)).unwrap();
        assert_eq!(v2["change_reason"], Value::Null);
        assert!(gap(&store).is_some());
        let listed: Vec<Value> = store
            .get_versions("a", &VersionsOptions::default())
            .unwrap()
            .into_iter()
            .map(|v| v["replaced_because"].clone())
            .collect();
        assert_eq!(listed, [Value::Null, json!("Fix the typo")]);
    }

    #[test]
    fn a_remote_reader_gets_the_reason_only_when_the_successor_is_visible() {
        let store = crate::test_support::store();
        let body = |text: &str, private: bool| {
            let mut input = PageInput {
                page_type: "note".into(),
                title: "Why".into(),
                compiled_truth: text.into(),
                ..PageInput::default()
            };
            if private {
                input.frontmatter = json!({ "visibility": "private" }).as_object().cloned();
            }
            store
                .put_page("why", &input, &PutPageOptions::default())
                .unwrap();
        };
        let reason = |reason: &str| CreateVersionOptions {
            source_id: None,
            reason: Some(reason.to_owned()),
            history_gap: None,
            reason_source: None,
            preimage: None,
        };
        body("v1", false);
        store.create_version_opts("why", &reason("one")).unwrap();
        body("v2", true);
        store.create_version_opts("why", &reason("two")).unwrap();
        body("v3", false);
        store.create_version_opts("why", &reason("three")).unwrap();
        let read = |remote: bool| -> Vec<(String, Value)> {
            let options = VersionsOptions {
                exclude_private: remote.then(|| crate::facts::PrivacyPolicy {
                    entity_privacy: true,
                    ..crate::facts::PrivacyPolicy::default()
                }),
                ..VersionsOptions::default()
            };
            store
                .get_versions("why", &options)
                .unwrap()
                .into_iter()
                .map(|v| {
                    (
                        v["compiled_truth"].as_str().unwrap().to_owned(),
                        v["replaced_because"].clone(),
                    )
                })
                .collect()
        };
        // A trusted read shows every stored reason.
        assert_eq!(
            read(false),
            [
                ("v3".to_owned(), json!("three")),
                ("v2".to_owned(), json!("two")),
                ("v1".to_owned(), json!("one"))
            ]
        );
        // A remote read drops the private snapshot, and the snapshot before it loses its reason
        // because its successor is the one that is hidden.
        assert_eq!(
            read(true),
            [
                ("v3".to_owned(), json!("three")),
                ("v1".to_owned(), Value::Null)
            ]
        );
    }

    /// Turns a stored page into a segmented shell the way PGLite's `createSegmentedPageShell` leaves it: NULL body
    /// columns and no content hash. The page_body family writes these; the test writes the record directly.
    fn make_shell(store: &Store, slug: &str) -> PageRecord {
        store
            .write(|tx| {
                let mut page = read_page(&*tx, DEFAULT_SOURCE, slug)?.unwrap();
                page.compiled_truth = PageText::null();
                page.timeline = PageText::null();
                page.content_hash = None;
                page.chunker_version = Some(0);
                write_page(tx, &page)?;
                Ok(page)
            })
            .unwrap()
    }

    /// The newest version stamped with the tier answers; another page's versions, another tier and a
    /// page with no version answer none, and a version with no stored tier reads as `unknown`.
    #[test]
    fn read_latest_version_id_at_tier_answers_the_newest_version_stamped_with_the_tier() {
        let store = crate::test_support::store();
        let page = put(&store, "notes/tiered");
        let other = put(&store, "notes/other");
        let version = |id: u64, page_id: u64, tier: Option<&str>| -> VersionRecord {
            serde_json::from_value(json!({
                "id": id, "page_id": page_id, "compiled_truth": "body", "timeline": "", "title": "T", "type": "note",
                "tags": [], "frontmatter": {}, "source_path": null, "content_hash": "abc", "knowledge_revision": "r1",
                "is_deleted": false, "snapshot_at_us": 3, "trust_tier": tier,
            }))
            .unwrap()
        };
        store
            .write(|tx| {
                for v in [
                    version(1, page.id, Some("user_confirmed")),
                    version(2, page.id, Some("agent_written")),
                    version(3, page.id, Some("user_confirmed")),
                    version(4, page.id, None),
                    version(5, other.id, Some("user_confirmed")),
                ] {
                    put_json(tx, &keys::version(v.page_id, v.id), &v)?;
                }
                Ok(())
            })
            .unwrap();
        let at = |page_id: u64, tier: &str| {
            store
                .read_latest_version_id_at_tier(i64::try_from(page_id).unwrap(), tier)
                .unwrap()
        };
        assert_eq!(at(page.id, "user_confirmed"), Some(3));
        assert_eq!(at(page.id, "agent_written"), Some(2));
        assert_eq!(at(page.id, "unknown"), Some(4));
        assert_eq!(at(page.id, "tool_observed"), None);
        assert_eq!(at(other.id, "agent_written"), None);
        assert_eq!(at(page.id + other.id + 100, "user_confirmed"), None);
        assert_eq!(
            store
                .read_latest_version_id_at_tier(-1, "user_confirmed")
                .unwrap(),
            None
        );
        assert!(
            store
                .read_latest_version_id_at_tier(1, "user\u{0}")
                .is_err()
        );
    }

    #[test]
    fn a_page_record_written_before_nullable_fields_reads_and_writes_back_unchanged() {
        let legacy = json!({
            "id": 7, "source_id": "default", "slug": "a", "type": "note", "page_kind": "markdown", "title": "A",
            "compiled_truth": "body", "timeline": "", "frontmatter": {}, "content_hash": "abc",
            "source_path": null, "knowledge_revision": "r1", "text_projection_revision": null,
            "created_at_us": 1, "updated_at_us": 2, "deleted_at_us": null, "effective_date_us": null,
            "effective_date_source": null, "import_filename": null, "source_kind": null, "source_uri": null,
            "ingested_via": null, "ingested_at_us": null, "tags": []
        });
        let page: PageRecord = serde_json::from_value(legacy.clone()).unwrap();
        assert_eq!(page.compiled_truth, "body");
        assert_eq!(page.timeline, "");
        assert!(!page.timeline.is_null());
        assert_eq!(page.content_hash.as_deref(), Some("abc"));
        assert_eq!(page.chunker_version, None);
        assert_eq!(serde_json::to_value(&page).unwrap(), legacy);
        let shown = page.to_page();
        assert_eq!(shown["compiled_truth"], "body");
        assert_eq!(shown["content_hash"], "abc");
        assert!(shown.get("chunker_version").is_none());

        let legacy_version = json!({
            "id": 1, "page_id": 7, "compiled_truth": "body", "timeline": "", "title": "A", "type": "note",
            "tags": [], "frontmatter": {}, "source_path": null, "content_hash": "abc",
            "knowledge_revision": "r1", "is_deleted": false, "snapshot_at_us": 3
        });
        let version: VersionRecord = serde_json::from_value(legacy_version.clone()).unwrap();
        assert_eq!(version.compiled_truth, "body");
        assert_eq!(serde_json::to_value(&version).unwrap(), legacy_version);
    }

    #[test]
    fn page_text_reads_null_as_empty_text_but_never_equals_it() {
        let null = PageText::null();
        assert!(null.is_null());
        assert_eq!(null.as_deref(), None);
        assert_eq!(&*null, "");
        assert_ne!(null, *"");
        assert_ne!(null, PageText::from(String::new()));
        assert_eq!(serde_json::to_value(&null).unwrap(), Value::Null);
        let text = PageText::from("x");
        assert_eq!(text, "x");
        assert_eq!(text, String::from("x"));
        assert_eq!(
            serde_json::from_value::<PageText>(Value::Null).unwrap(),
            null
        );
        assert!(crate::chunks::auto_chunks(&PageRecord {
            compiled_truth: null.clone(),
            timeline: null,
            ..serde_json::from_value(json!({
                "id": 1, "source_id": "default", "slug": "s", "type": "note", "page_kind": "markdown", "title": "S",
                "compiled_truth": null, "timeline": null, "frontmatter": {}, "knowledge_revision": "r",
                "created_at_us": 0, "updated_at_us": 0
            }))
            .unwrap()
        })
        .is_empty());
    }

    #[test]
    fn update_slug_refuses_a_null_body_with_no_segmented_generation_and_moves_nothing() {
        let store = crate::test_support::store();
        put(&store, "big");
        // A NULL body with no body state behind it: PGLite's CHECK makes this row impossible.
        make_shell(&store, "big");
        let err = store.update_slug("big", "big-2", None).unwrap_err();
        assert_eq!(err.code, crate::error::INVALID_STATE);
        assert_eq!(
            err.message,
            "updateSlug refuses page big (source=default): its body is NULL and no segmented body generation holds it"
        );
        let scope = ReadScope::default();
        assert!(store.read_page_snapshot("big", &scope).unwrap().is_some());
        assert!(store.read_page_snapshot("big-2", &scope).unwrap().is_none());
        assert!(
            store
                .get_versions("big", &VersionsOptions::default())
                .unwrap()
                .is_empty()
        );
        // An inline page still renames.
        put(&store, "small");
        assert_eq!(store.update_slug("small", "small-2", None).unwrap(), 1);
    }

    #[test]
    fn an_impossible_effective_date_is_refused_and_writes_nothing() {
        let store = crate::test_support::store();
        for bad in ["2026-02-30", "2026-02-30T00:00:00Z", "2026-13-01"] {
            let input = PageInput {
                page_type: "note".into(),
                title: "dated".into(),
                compiled_truth: "body".into(),
                effective_date: Some(bad.into()),
                ..PageInput::default()
            };
            let err = store
                .put_page("dated", &input, &PutPageOptions::default())
                .unwrap_err();
            assert_eq!(err.code, crate::error::INVALID_ARGUMENT, "{bad}");
            assert!(
                read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "dated")
                    .unwrap()
                    .is_none()
            );
        }
    }

    #[test]
    fn a_segmented_shell_page_reads_back_with_null_body_and_content_hash() {
        let store = crate::test_support::store();
        put(&store, "big");
        let shell = make_shell(&store, "big");
        let read = store.read().unwrap();
        let stored = read_page(&*read, DEFAULT_SOURCE, "big").unwrap().unwrap();
        assert!(stored.compiled_truth.is_null() && stored.timeline.is_null());
        assert_eq!(stored.content_hash, None);
        assert_eq!(stored.chunker_version, Some(0));
        assert_eq!(stored.knowledge_revision, shell.knowledge_revision);
        drop(read);
        let snapshot = store
            .read_page_snapshot("big", &ReadScope::default())
            .unwrap()
            .unwrap();
        let page = &snapshot["page"];
        assert_eq!(page["content_hash"], Value::Null);
        assert_eq!(page["compiled_truth"], Value::Null);
        assert_eq!(page["timeline"], Value::Null);
        assert!(page.get("chunker_version").is_none());
        let listed = store.list_pages(&PageFilters::default()).unwrap();
        assert_eq!(listed[0]["content_hash"], Value::Null);
        assert_eq!(listed[0]["compiled_truth"], Value::Null);
    }

    /// PGLite's `bodyWriteChunkVersion` and its new-page `LEAST(chunker_version ?? 0, fence - 1)`.
    #[test]
    fn put_page_writes_the_chunker_version_pglite_writes() {
        let store = crate::test_support::store();
        let write = |slug: &str, body: &str, timeline: &str, version: Option<f64>| {
            let input = PageInput {
                page_type: "note".into(),
                title: slug.into(),
                compiled_truth: body.into(),
                timeline: Some(timeline.into()),
                chunker_version: version,
                ..PageInput::default()
            };
            let options = PutPageOptions {
                index: Some(false),
                ..PutPageOptions::default()
            };
            store.put_page(slug, &input, &options).map(|_| {
                read_page(&*store.read().unwrap(), DEFAULT_SOURCE, slug)
                    .unwrap()
                    .unwrap()
                    .chunker_version
            })
        };
        let stamp = |slug: &str, version: i16| {
            store
                .write(|tx| {
                    let mut page = read_page(&*tx, DEFAULT_SOURCE, slug)?.unwrap();
                    page.chunker_version = Some(version);
                    write_page(tx, &page)
                })
                .unwrap();
        };
        let fence = "<!--- gbrain:takes:end -->";
        assert_eq!(write("n", "a", "", None).unwrap(), Some(0));
        assert_eq!(write("g", "a", "", Some(2.0)).unwrap(), Some(2));
        assert_eq!(write("h", "a", "", Some(9.0)).unwrap(), Some(3));
        assert_eq!(write("m", "a", "", Some(-7.0)).unwrap(), Some(-7));
        let bad = write("x", "a", "", Some(1.5)).unwrap_err();
        assert_eq!(bad.code, INVALID_ARGUMENT);
        assert_eq!(
            bad.message,
            "invalid input syntax for type smallint: \"1.5\""
        );
        let low = write("x", "a", "", Some(-40000.0)).unwrap_err();
        assert_eq!(
            low.message,
            "value \"-40000\" is out of range for type smallint"
        );
        stamp("n", 4);
        assert_eq!(
            write("n", "a", "", Some(1.0)).unwrap(),
            Some(4),
            "same body keeps"
        );
        assert_eq!(
            write("n", "b", "", None).unwrap(),
            Some(3),
            "body drops below the fence"
        );
        stamp("n", 4);
        assert_eq!(
            write("n", "b", "t", None).unwrap(),
            Some(3),
            "timeline drops too"
        );
        stamp("n", 2);
        assert_eq!(
            write("n", "c", "t", None).unwrap(),
            Some(2),
            "below the fence stays"
        );
        assert_eq!(
            write("n", fence, "t", None).unwrap(),
            Some(-1),
            "new protected text"
        );
        assert_eq!(
            write("n", "d", "t", None).unwrap(),
            Some(-1),
            "old protected text"
        );
        assert_eq!(
            write("n", "e", "t", None).unwrap(),
            Some(-1),
            "a marked page stays marked"
        );
        stamp("n", 4);
        assert_eq!(write("n", fence, "t", None).unwrap(), Some(-1));
        stamp("n", 4);
        assert_eq!(
            write("n", fence, "t", None).unwrap(),
            Some(4),
            "same body keeps, even protected"
        );
        // A seal stamps the safe fence version.
        store
            .upsert_chunks(
                "g",
                &[],
                &crate::chunks::UpsertChunksOptions {
                    seal: true,
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(
            read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "g")
                .unwrap()
                .unwrap()
                .chunker_version,
            Some(SAFE_FENCE_CHUNKER_VERSION)
        );
    }

    #[test]
    fn put_page_keeps_the_stored_chunker_version() {
        let store = crate::test_support::store();
        put(&store, "inline");
        store
            .write(|tx| {
                let mut page = read_page(&*tx, DEFAULT_SOURCE, "inline")?.unwrap();
                page.chunker_version = Some(3);
                write_page(tx, &page)
            })
            .unwrap();
        let again = put(&store, "inline");
        assert_eq!(
            again.chunker_version,
            Some(3),
            "put_page keeps the stored chunker_version"
        );
    }

    #[test]
    fn an_empty_write_over_a_shell_is_refused() {
        let store = crate::test_support::store();
        put(&store, "big");
        make_shell(&store, "big");
        let empty = PageInput {
            page_type: "note".into(),
            title: "big".into(),
            ..PageInput::default()
        };
        let refused = store
            .put_page("big", &empty, &PutPageOptions::default())
            .unwrap_err();
        assert_eq!(refused.code, EMPTY_OVERWRITE);
        assert!(refused.message.contains("(segmented)"));
        let allowed = PutPageOptions {
            allow_empty_overwrite: true,
            ..PutPageOptions::default()
        };
        // Allowed, the write reaches PGLite's body CHECK, which refuses it too (item 11).
        let checked = store.put_page("big", &empty, &allowed).unwrap_err();
        assert_eq!(checked.code, CONSTRAINT_VIOLATION);
        assert_eq!(checked.message, BODY_STORAGE_CHECK);
        let page = read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "big")
            .unwrap()
            .unwrap();
        assert!(page.compiled_truth.is_null());
    }

    #[test]
    fn a_body_write_over_a_shell_is_refused_by_the_body_check_and_stores_nothing() {
        let store = crate::test_support::store();
        put(&store, "seg");
        let shell = make_shell(&store, "seg");
        let body = PageInput {
            page_type: "note".into(),
            title: "seg".into(),
            compiled_truth: "a whole body".into(),
            ..PageInput::default()
        };
        let live = store
            .put_page("seg", &body, &PutPageOptions::default())
            .unwrap_err();
        assert_eq!(live.code, CONSTRAINT_VIOLATION);
        assert_eq!(live.message, BODY_STORAGE_CHECK);
        let after = read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "seg")
            .unwrap()
            .unwrap();
        assert_eq!(after.knowledge_revision, shell.knowledge_revision);
        assert!(after.compiled_truth.is_null() && after.timeline.is_null());
        assert_eq!(after.content_hash, None);
        // A soft-deleted shell refuses too: PGLite's update revives the row and hits the same CHECK.
        store.soft_delete_page("seg", None).unwrap();
        let deleted = store
            .put_page("seg", &body, &PutPageOptions::default())
            .unwrap_err();
        assert_eq!(deleted.code, CONSTRAINT_VIOLATION);
        let still = read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "seg")
            .unwrap()
            .unwrap();
        assert!(still.deleted_at_us.is_some() && still.compiled_truth.is_null());
        // An inline page is unaffected.
        put(&store, "plain");
        store
            .put_page("plain", &body, &PutPageOptions::default())
            .unwrap();
    }

    #[test]
    fn rename_page_moves_the_page_and_keeps_its_id() {
        let store = crate::test_support::store();
        put(&store, "old");
        store.add_tag("old", "t", None).unwrap();
        let before = read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "old")
            .unwrap()
            .unwrap();
        let moved = store
            .write(|tx| rename_page(tx, &*store.env, &before, "New/Place"))
            .unwrap();
        assert_eq!(moved.slug, "new/place");
        assert_eq!(moved.id, before.id);
        assert_ne!(moved.knowledge_revision, before.knowledge_revision);
        assert_eq!(moved.text_projection_revision, None);
        assert!(moved.updated_at_us >= before.updated_at_us);
        let read = store.read().unwrap();
        assert!(read_page(&*read, DEFAULT_SOURCE, "old").unwrap().is_none());
        let stored = read_page_by_id(&*read, before.id).unwrap().unwrap();
        assert_eq!(stored.slug, "new/place");
        assert_eq!(stored.tags, vec!["t".to_string()]);
        assert_eq!(
            store.get_tags("new/place", &ReadScope::default()).unwrap(),
            vec!["t".to_string()]
        );
    }

    #[test]
    fn rename_page_to_the_same_slug_keeps_the_revision() {
        let store = crate::test_support::store();
        let before = put(&store, "same");
        let moved = store
            .write(|tx| rename_page(tx, &*store.env, &before, "same"))
            .unwrap();
        assert_eq!(moved.knowledge_revision, before.knowledge_revision);
        assert_eq!(
            moved.text_projection_revision,
            before.text_projection_revision
        );
        assert!(
            read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "same")
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn rename_page_refuses_a_taken_or_bad_slug_and_keeps_nothing() {
        let store = crate::test_support::store();
        let a = put(&store, "a");
        put(&store, "b");
        let taken = store
            .write(|tx| rename_page(tx, &*store.env, &a, "b"))
            .unwrap_err();
        assert_eq!(taken.code, CONSTRAINT_VIOLATION);
        let bad = store
            .write(|tx| rename_page(tx, &*store.env, &a, ""))
            .unwrap_err();
        assert_eq!(bad.code, INVALID_SLUG);
        let read = store.read().unwrap();
        let stored = read_page(&*read, DEFAULT_SOURCE, "a").unwrap().unwrap();
        assert_eq!(stored.knowledge_revision, a.knowledge_revision);
        assert_eq!(
            read_page(&*read, DEFAULT_SOURCE, "b")
                .unwrap()
                .unwrap()
                .title,
            "b"
        );
    }

    fn put_at(store: &Store, slug: &str, path: Option<&str>, source: Option<&str>) -> Result<()> {
        let input = PageInput {
            page_type: "note".into(),
            title: slug.into(),
            compiled_truth: "body".into(),
            source_path: path.map(String::from),
            ..PageInput::default()
        };
        let options = PutPageOptions {
            source_id: source.map(String::from),
            ..PutPageOptions::default()
        };
        store.put_page(slug, &input, &options).map(|_| ())
    }

    fn origin_keys(store: &Store) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        scan_prefix(
            &*store.read().unwrap(),
            &[keys::PAGE_ORIGIN],
            false,
            &mut |k, _| {
                out.push(k.to_vec());
                true
            },
        )
        .unwrap();
        out
    }

    fn holders(error: &StoreError) -> Value {
        assert_eq!(error.code, ORIGIN_CLAIMED);
        serde_json::from_str(&error.message).unwrap()
    }

    #[test]
    fn a_second_live_page_cannot_record_a_page_origin() {
        let store = crate::test_support::store();
        put_at(&store, "a", Some("notes/a.md"), None).unwrap();
        let refused = put_at(&store, "b", Some("notes/a.md"), None).unwrap_err();
        assert_eq!(
            holders(&refused),
            json!({"source_id": "default", "source_path": "notes/a.md", "holders": ["a"], "slug": "b"})
        );
        // A refused write stores nothing.
        assert!(
            read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "b")
                .unwrap()
                .is_none()
        );
        // Writing the holder again without a path keeps its path; writing it with its own path
        // is not a second claim.
        put_at(&store, "a", None, None).unwrap();
        put_at(&store, "a", Some("notes/a.md"), None).unwrap();
        let a = read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "a")
            .unwrap()
            .unwrap();
        assert_eq!(a.source_path.as_deref(), Some("notes/a.md"));
        // An empty path is never a claim.
        put_at(&store, "c", Some(""), None).unwrap();
        put_at(&store, "d", Some(""), None).unwrap();
        // Another source may record the same path.
        store
            .upsert_source(&crate::sources::SourceInput {
                id: "other".into(),
                ..Default::default()
            })
            .unwrap();
        put_at(&store, "b", Some("notes/a.md"), Some("other")).unwrap();
        assert_eq!(origin_keys(&store).len(), 2);
    }

    #[test]
    fn a_guarded_delete_removes_a_page_only_while_it_holds_the_revision_read() {
        let store = crate::test_support::store();
        put_at(&store, "a", None, None).unwrap();
        let live = |slug: &str| {
            read_page(&*store.read().unwrap(), DEFAULT_SOURCE, slug)
                .unwrap()
                .is_some()
        };
        let revision = read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "a")
            .unwrap()
            .unwrap()
            .knowledge_revision;
        // A stale revision, a null revision (this store never has one) and another source leave the page.
        store
            .delete_page_if_unchanged("a", None, Some("stale"), None)
            .unwrap();
        store
            .delete_page_if_unchanged("a", None, None, None)
            .unwrap();
        store
            .delete_page_if_unchanged("a", Some("other"), Some(&revision), None)
            .unwrap();
        assert!(live("a"));
        // The revision it holds removes it; a repeat, or a page that is gone, is not an error.
        store
            .delete_page_if_unchanged("a", None, Some(&revision), None)
            .unwrap();
        assert!(!live("a"));
        store
            .delete_page_if_unchanged("a", None, Some(&revision), None)
            .unwrap();
    }

    #[test]
    fn a_soft_deleted_page_frees_its_origin_and_cannot_take_it_back() {
        let store = crate::test_support::store();
        put_at(&store, "a", Some("notes/a.md"), None).unwrap();
        store.soft_delete_page("a", None).unwrap();
        assert!(origin_keys(&store).is_empty());
        put_at(&store, "b", Some("notes/a.md"), None).unwrap();
        // Reviving the tombstone, by restore or by a write, would make a second live claimant.
        let restore = store.restore_page("a", None).unwrap_err();
        assert_eq!(holders(&restore)["holders"], json!(["b"]));
        assert_eq!(holders(&restore)["slug"], json!("a"));
        let revive = put_at(&store, "a", None, None).unwrap_err();
        assert_eq!(holders(&revive)["source_path"], json!("notes/a.md"));
        let a = read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "a")
            .unwrap()
            .unwrap();
        assert!(a.deleted_at_us.is_some());
        // Once the claimant is gone for good, the tombstone comes back with its origin.
        store.delete_page("b", None).unwrap();
        assert!(origin_keys(&store).is_empty());
        assert!(store.restore_page("a", None).unwrap());
        assert_eq!(origin_keys(&store).len(), 1);
    }

    #[test]
    fn a_renamed_page_keeps_one_origin_key() {
        let store = crate::test_support::store();
        put_at(&store, "a", Some("notes/a.md"), None).unwrap();
        let before = read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "a")
            .unwrap()
            .unwrap();
        store
            .write(|tx| rename_page(tx, &*store.env, &before, "z"))
            .unwrap();
        assert_eq!(origin_keys(&store).len(), 1);
        let refused = put_at(&store, "b", Some("notes/a.md"), None).unwrap_err();
        assert_eq!(holders(&refused)["holders"], json!(["z"]));
    }

    fn seal(store: &Store, slug: &str, search_timeline: Option<&str>) {
        let options = crate::chunks::UpsertChunksOptions {
            seal: true,
            search_timeline: search_timeline.map(str::to_owned),
            ..crate::chunks::UpsertChunksOptions::default()
        };
        store.upsert_chunks(slug, &[], &options).unwrap();
    }

    fn stored_timeline(store: &Store, page_id: u64) -> Option<SearchTimeline> {
        search_timeline(&*store.read().unwrap(), page_id).unwrap()
    }

    #[test]
    fn a_seal_keeps_the_search_timeline_and_a_title_or_timeline_write_forgets_it() {
        let store = crate::test_support::store();
        let page = put(&store, "a");
        assert_eq!(stored_timeline(&store, page.id), None);

        // NUL goes; the cut counts characters, not bytes.
        let long = format!("é\0{}", "x".repeat(SEARCH_TIMELINE_MAX_CHARS));
        seal(&store, "a", Some(&long));
        let sealed = read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "a")
            .unwrap()
            .unwrap();
        let kept = stored_timeline(&store, page.id).unwrap();
        assert_eq!(kept.revision, page.knowledge_revision);
        assert_eq!(
            sealed.text_projection_revision.as_deref(),
            Some(kept.revision.as_str())
        );
        assert_eq!(kept.timeline.chars().count(), SEARCH_TIMELINE_MAX_CHARS);
        assert!(kept.timeline.starts_with("éx"));

        // A write that does not seal, or a seal that sends no text, keeps the record.
        let unsealed = crate::chunks::UpsertChunksOptions {
            search_timeline: Some("ignored".into()),
            ..crate::chunks::UpsertChunksOptions::default()
        };
        store.upsert_chunks("a", &[], &unsealed).unwrap();
        seal(&store, "a", None);
        assert_eq!(stored_timeline(&store, page.id), Some(kept.clone()));

        // A putPage sets the title and timeline, so the record goes, also when nothing changed.
        let same = PageInput {
            page_type: "note".into(),
            title: "a".into(),
            compiled_truth: "body".into(),
            ..PageInput::default()
        };
        store
            .put_page("a", &same, &PutPageOptions::default())
            .unwrap();
        let unchanged = read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "a")
            .unwrap()
            .unwrap();
        assert_eq!(unchanged.knowledge_revision, kept.revision);
        assert_eq!(stored_timeline(&store, page.id), None);
        seal(&store, "a", Some(&long));
        assert_eq!(stored_timeline(&store, page.id), Some(kept.clone()));

        // A new revision: the record goes, and the store's own seal does not write it again.
        let input = PageInput {
            page_type: "note".into(),
            title: "a".into(),
            compiled_truth: "new body".into(),
            ..PageInput::default()
        };
        store
            .put_page("a", &input, &PutPageOptions::default())
            .unwrap();
        let moved = read_page(&*store.read().unwrap(), DEFAULT_SOURCE, "a")
            .unwrap()
            .unwrap();
        assert_ne!(moved.knowledge_revision, kept.revision);
        assert_eq!(
            moved.text_projection_revision.as_deref(),
            Some(moved.knowledge_revision.as_str())
        );
        assert_eq!(stored_timeline(&store, page.id), None);

        seal(&store, "a", Some("2026-01-01 event"));
        let resealed = stored_timeline(&store, page.id).unwrap();
        assert_eq!(resealed.revision, moved.knowledge_revision);
        assert_eq!(resealed.timeline, "2026-01-01 event");

        // A write through `write_page` that changes the title forgets it; one that keeps both
        // values (a tag change, a soft delete) keeps it.
        store
            .write(|tx| {
                let mut page = read_page(&*tx, DEFAULT_SOURCE, "a")?.unwrap();
                page.updated_at_us += 1;
                write_page(tx, &page)
            })
            .unwrap();
        assert_eq!(stored_timeline(&store, page.id), Some(resealed));
        store
            .write(|tx| {
                let mut page = read_page(&*tx, DEFAULT_SOURCE, "a")?.unwrap();
                page.title = "renamed title".into();
                write_page(tx, &page)
            })
            .unwrap();
        assert_eq!(stored_timeline(&store, page.id), None);
        seal(&store, "a", Some("2026-01-01 event"));

        store.delete_page("a", None).unwrap();
        assert_eq!(stored_timeline(&store, page.id), None);
    }

    /// A legacy page keeps its lowercase-only decomposed key beside a composed twin; the TypeScript read matches
    /// `p.slug = $1` exactly, so a read by the decomposed spelling gets the decomposed page, not the twin.
    #[test]
    fn a_decomposed_page_beside_its_composed_twin_reads_by_its_own_spelling() {
        let store = crate::test_support::store();
        let composed = "notes/caf\u{e9}";
        let decomposed = "notes/cafe\u{301}";
        let twin = put(&store, composed);
        let legacy = put(&store, "notes/legacy-twin");
        store
            .write(|tx| {
                let mut page = read_page(&*tx, DEFAULT_SOURCE, "notes/legacy-twin")?.unwrap();
                tx.delete(&page_key(&page.source_id, &page.slug))?;
                page.slug = decomposed.into();
                write_page(tx, &page)
            })
            .unwrap();
        assert_ne!(twin.id, legacy.id);
        let id_of = |spelling: &str| {
            store
                .read_page_snapshot(spelling, &ReadScope::default())
                .unwrap()
                .map(|s| s["page"]["id"].as_u64().unwrap())
        };
        assert_eq!(id_of(decomposed), Some(legacy.id));
        assert_eq!(id_of(composed), Some(twin.id));
        // Capitals are lowered first: the caller's lowercase spelling still wins over the normal one.
        assert_eq!(id_of("NOTES/CAFE\u{301}"), Some(legacy.id));
    }
}
