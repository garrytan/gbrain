//! Group 5 facts members, the conversation publication and relink reads
//! (src/core/engine-sql/facts-conversation.ts). Every member only reads.
//!
//! Write journal (`persistence_requests`, `persistence_counters`). A request's `compacted` flag is
//! the record's `compacted` field; a request the store admitted natively has none, which is false.
//! - `findSpentConversationRequest(principalKind, principalId, requestId, digest)`: the writer's
//!   request `requestId` when its digest is not `digest`, or it was compacted and did not commit,
//!   `{ request_id }`; null otherwise. A `requestId` that is not a UUID is an error (`::uuid`).
//! - `listConversationBatchRequests(principalKind, principalId, sourceId, anchorSlug)`: the
//!   writer's `submit_job` requests on the anchor page that did not commit and are not compacted,
//!   in journal order, each `{ id, request_id, state, error_code, members }`; `members` lists
//!   `{ generation, attempt }` of each `intent.pages` entry, null for no entries.
//! - `readStoredConversationEntry(id, generation)`: the first `intent.pages` entry of request `id`
//!   (not compacted) whose `generation` text is `generation`, null otherwise.
//! - `readPrincipalCounters(key)`: `{ outstanding_count, terminal_bytes, lifetime_ids }`, null when
//!   the key has no counter row.
//!
//! Pages and aliases.
//! - `countConversationPagesToExtract(sourceId, pageTypes, force, excludeCron, allowJobs)`: the
//!   live pages of the source whose type is in `pageTypes` that have, unless `force`, no unexpired
//!   terminal or non-extractable (v2) outcome row. With `excludeCron` (GST-5464) an OpenClaw cron
//!   page (`cron_page_excluded`, the SQL of `cronExcludedPageSql`) is not counted unless its job is
//!   in `allowJobs`.
//! - `listMergedEntityAliases(sourceId, slugs)`: for each distinct slug that is an alias with no
//!   live page of its own and a live canonical page, `{ alias_slug, canonical_slug }`.
//! - `listActiveDerivedOwnerEntities(sourceId, slugs)`: the distinct slugs among `slugs` that are the
//!   entity of a live (unexpired, not past `valid_until`) derived conversation row of the source
//!   (source `cli:extract-conversation-facts%`, no audit-row source), as a JSON array of strings in
//!   byte order. It reads fact rows only: no page, visibility or soft-delete filter applies.
//! - `listEntityHintPages(sourceId, slugs)`: the live pages among `slugs`, in page id order, each
//!   `{ slug, type, frontmatter, retired, folder_restricted }`. `folder_restricted` is
//!   `folderRestrictedSql`: the page carries a stamped folder rule or sits under a pending prefix.
//! - `readRelinkSource(sourceId)`: `{ incarnation, archived, local_path, kind }` (`config->>'kind'`),
//!   null for an unknown source.
//! - `readReextractOutcomeRow(sourceId, slug)`: on a live page, its newest unexpired terminal (v2)
//!   outcome row, `{ id, source_session, hash, effective_date }` with the page's content hash (empty
//!   when it has none) and its effective date (an ISO instant, null when it has none).
//!
//! Fact rows.
//! - `readConversationSlotValueHash(sourceId, entitySlug, dimension, validFrom)`: the value hash of
//!   the slot's newest live, unsuperseded conversation row valid at or before `validFrom` (ties:
//!   the larger id), `{ value_hash }`; null for none.
//! - `listPurgeTombstoneMatches(sourceId, claims)`: the 1-based positions of the claims (the four
//!   arrays read side by side, a shorter one padded with NULL) that a `fact_purges` tombstone of
//!   the claim's visibility and fingerprint covers, under `*`, under the claim's entity, or under
//!   any subject for an unbacked name key; an outcome marker of an audit (or NULL) source never
//!   matches.
//! - `findSameClaimFenceRow(sourceId, slug, fact, source)`: the oldest unexpired fence row of the
//!   page with the claim `fact` and the source `source`, `{ id, visibility }`.
//! - `findOntologyTwin(sourceId, slug, factId)`: a row of the page on entity `slug` with fact
//!   `factId`'s dimension, value hash and valid-from (not that row), an unexpired one first, then
//!   by id, `{ id }`.
//! - `listUnbackedConversationRows` / `listUnlinkedConversationRows(sourceId, slugs)`: the live
//!   derived conversation rows of the pages on an unbacked name key / with no entity, by page then
//!   id.
//! - `listClearedRelinkedFacts(sourceId, slug, candidates?, activeScope?)`: the page's expired
//!   conversation rows, newest first, `{ fact, entity_slug, context, carried }` (#10443); `carried`
//!   is true for a relinked row whose entity page is live. `candidates` keeps only those claims.
//!   With `activeScope` (GST-5200) active rows are read too: an active row the publication retires
//!   (`none`: no row; `all`: every active row; `windows`: an anchored row whose window key is in
//!   `replace`, or with `live` set an unanchored row or one whose key is not in `live`) sorts
//!   first and may be carried, an expired row may be carried, and a kept active row is listed but
//!   never carried.
//! - `countEmbeddedFactsAmong(sourceId, ids)`: how many of the distinct `ids` are rows of the
//!   source with an embedding.
//! - `readFactContext(sourceId, id)`: `{ context }` of the source's fact `id`, null for none.

use super::conversation::{
    ConversationPageArgs, anchored, derived_row, key_in, relinked, speaker_unknown, window_key,
};
use super::purge::unbacked;
use super::purge_ledger::purge_hash_under;
use super::unwithdrawn_restore_write::pg_int;
use super::{AUDIT_ROW_SOURCES, FactRecord, entity_rows, fact_by_number, page_rows, read_fact};
use crate::Store;
use crate::aliases::read_slug_alias;
use crate::cli_reads::pg_text::{btrim, pg_lower};
use crate::cli_reads::reads::retired;
use crate::env::{is_uuid, iso, parse_iso};
use crate::error::{Result, StoreError};
use crate::journal::RequestRecord;
use crate::jsonb::order as jsonb_order;
use crate::kv::{KvRead, scan_prefix};
use crate::links::no_nul;
use crate::pages::read_page;
use crate::persistence::read_counter;
use crate::sources::read_source;
use crate::timeline_queries::jsonb_field_text;
use crate::trust::fingerprint::WithdrawalMatcher;
use crate::{get_json, keys};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;

/// `TERMINAL_AUDIT_SOURCE`.
const TERMINAL_SOURCE: &str = "cli:extract-conversation-facts:terminal:v2";
/// `NON_EXTRACTABLE_AUDIT_SOURCE`.
const NON_EXTRACTABLE_SOURCE: &str = "cli:extract-conversation-facts:non-extractable:v2";
/// `OUTCOME_MARKER_FACTS`.
const OUTCOME_MARKERS: [&str; 2] = ["EXTRACTION_COMPLETE", "EXTRACTION_NOT_APPLICABLE"];

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct SpentRequestArgs {
    pub principal_kind: String,
    pub principal_id: String,
    pub request_id: String,
    pub digest: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct BatchRequestArgs {
    pub principal_kind: String,
    pub principal_id: String,
    pub source_id: String,
    pub anchor_slug: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredEntryArgs {
    pub id: String,
    pub generation: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct CounterArgs {
    pub key: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct PagesToExtractArgs {
    pub source_id: String,
    pub page_types: Vec<String>,
    pub force: bool,
    /// GST-5464: leave out an OpenClaw cron page (`cron_page_excluded`) unless its job is in `allow_jobs`.
    pub exclude_cron: bool,
    pub allow_jobs: Vec<String>,
}

/// `listClearedRelinkedFacts`: the page, the claims to read (all when absent) and the active
/// rows the enclosing publication retires (expired rows only when absent).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ClearedRelinkedArgs {
    pub source_id: String,
    pub slug: String,
    pub candidates: Option<Vec<String>>,
    pub active_scope: Option<RelinkCarryActiveScope>,
}

/// `RelinkCarryActiveScope`: which active rows of the page the publication retires.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum RelinkCarryActiveScope {
    None,
    All,
    Windows {
        replace: Vec<String>,
        live: Option<Vec<String>>,
    },
}

impl RelinkCarryActiveScope {
    /// Whether the publication retires the row (an active row only).
    fn retiring(&self, f: &FactRecord) -> bool {
        if f.expired_at_us.is_some() {
            return false;
        }
        match self {
            Self::None => false,
            Self::All => true,
            Self::Windows { replace, live } => {
                let key = window_key(f);
                let replaced = !replace.is_empty()
                    && anchored(f)
                    && key_in(key.as_deref(), replace) == Some(true);
                let outside_live = live.as_ref().is_some_and(|live| {
                    !anchored(f) || key_in(key.as_deref(), live) == Some(false)
                });
                replaced || outside_live
            }
        }
    }

    /// Whether the row may hand its relink to a replacement row.
    fn eligible(&self, f: &FactRecord) -> bool {
        match self {
            Self::None => f.expired_at_us.is_some(),
            Self::All => true,
            Self::Windows { .. } => f.expired_at_us.is_some() || self.retiring(f),
        }
    }
}

/// A source and a list of slugs.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceSlugsArgs {
    pub source_id: String,
    pub slugs: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotValueArgs {
    pub source_id: String,
    pub entity_slug: String,
    pub dimension: String,
    pub valid_from: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct TombstoneClaims {
    pub facts: Vec<Option<String>>,
    pub visibilities: Vec<Option<String>>,
    pub entity_slugs: Vec<Option<String>>,
    pub sources: Vec<Option<String>>,
    /// The page the claims replay: with it every claim that is not an outcome marker answers a row
    /// flagged `is_purged` and `is_superseded` (#10895).
    pub page: Option<TombstonePage>,
}

/// `PurgeTombstoneClaims.page`: the claims' page and each claim's `valid_from` (ISO text or null).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct TombstonePage {
    pub slug: String,
    pub valid_froms: Vec<Option<String>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct TombstoneMatchArgs {
    pub source_id: String,
    pub claims: TombstoneClaims,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct SameClaimArgs {
    pub source_id: String,
    pub slug: String,
    pub fact: String,
    pub source: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct OntologyTwinArgs {
    pub source_id: String,
    pub slug: String,
    pub fact_id: f64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceArgs {
    pub source_id: String,
}

/// `readFactContext`: one fact of a source by id.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct FactContextArgs {
    pub source_id: String,
    pub id: f64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct EmbeddedAmongArgs {
    pub source_id: String,
    pub ids: Vec<f64>,
}

/// The fields of a page record a page scan needs.
#[derive(Deserialize)]
struct PageHead {
    slug: String,
    #[serde(rename = "type")]
    page_type: String,
    #[serde(default)]
    deleted_at_us: Option<i64>,
    /// Read with the plain visitor: a user key such as `$serde_json::private::RawValue` is data.
    #[serde(default, deserialize_with = "crate::jsonb::plain::de_map")]
    frontmatter: Map<String, Value>,
}

/// The slug label of an OpenClaw cron day page: the `([^/]+?)` of
/// `^conversations/openclaw/[0-9]{4}-[0-9]{2}-[0-9]{2}/cron-([^/]+?)-[0-9a-f]{8}(?:-p[0-9]+)?$` (the last hash and the
/// optional `-p<digits>` part sit at the end, so one split is possible), `None` when the slug is not such a page.
fn cron_slug_label(slug: &str) -> Option<&str> {
    let rest = slug.strip_prefix("conversations/openclaw/")?;
    let date = rest.as_bytes().get(..10)?;
    let digits = |s: &[u8]| s.iter().all(u8::is_ascii_digit);
    if !(digits(&date[..4])
        && date[4] == b'-'
        && digits(&date[5..7])
        && date[7] == b'-'
        && digits(&date[8..10]))
    {
        return None;
    }
    let after = rest.get(10..)?.strip_prefix("/cron-")?;
    if after.contains('/') {
        return None;
    }
    let hashed = |text: &'_ str| -> Option<usize> {
        let b = text.as_bytes();
        let at = b.len().checked_sub(9)?;
        let hex = b[at + 1..]
            .iter()
            .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'));
        (at >= 1 && b[at] == b'-' && hex).then_some(at)
    };
    let without_part = after.rfind("-p").filter(|&p| {
        let tail = &after.as_bytes()[p + 2..];
        !tail.is_empty() && tail.iter().all(u8::is_ascii_digit)
    });
    let body = without_part.map_or(after, |p| &after[..p]);
    hashed(body)
        .map(|at| &body[..at])
        .or_else(|| hashed(after).map(|at| &after[..at]))
}

/// `lower(trim(text))` with each run of characters outside `[a-z0-9._-]` made one `-`, `-` runs collapsed and the ends
/// trimmed of `-` (the `normCronJob` of `cronExcludedPageSql`, src/core/facts/noise-scrubber-config.ts).
fn norm_cron_job(text: &str) -> String {
    let lowered = pg_lower(btrim(text));
    let mut out = String::with_capacity(lowered.len());
    for c in lowered.chars() {
        let kept = matches!(c, 'a'..='z' | '0'..='9' | '.' | '_');
        if kept {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    out.trim_matches('-').to_string()
}

/// Whether `cronExcludedPageSql('p', excludeCron, allowJobs)` drops the page: an OpenClaw transcript archive page that is
/// a cron page (a `cron_job` in its archive, else a cron slug) and whose job is not one of `allow_jobs` (the normalized
/// `cron_job`, else, with no `cron_job`, the 1-22 character slug label). A missing or JSON-null harness makes the SQL's
/// `harness = 'openclaw'` unknown, not false: `NOT (unknown AND rest)` drops the page when the rest is true and keeps it
/// when the rest is false, so only a present harness other than `openclaw` keeps a cron page outright.
fn cron_page_excluded(page: &PageHead, allow_jobs: &[String]) -> bool {
    let archive = page
        .frontmatter
        .get("transcript_archive")
        .and_then(Value::as_object);
    let field = |name: &str| archive.and_then(|a| a.get(name)).and_then(jsonb_field_text);
    if field("harness").is_some_and(|harness| harness != "openclaw") {
        return false;
    }
    let cron_job = field("cron_job");
    let label = cron_slug_label(&page.slug);
    if cron_job.is_none() && label.is_none() {
        return false;
    }
    let listed = |name: &str| allow_jobs.iter().any(|j| j == name);
    let by_job = cron_job
        .as_deref()
        .map(norm_cron_job)
        .is_some_and(|n| !n.is_empty() && listed(&n));
    let by_slug = cron_job.is_none()
        && label.is_some_and(|l| (1..=22).contains(&l.chars().count()) && listed(&pg_lower(l)));
    !(by_job || by_slug)
}

/// The pages of a source, decoded as [`PageHead`].
fn source_pages(read: &dyn KvRead, source_id: &str) -> Result<Vec<PageHead>> {
    let mut out = Vec::new();
    let mut failure = None;
    scan_prefix(
        read,
        &keys::text(keys::PAGE, &[source_id, ""]),
        false,
        &mut |_, v| match serde_json::from_slice::<PageHead>(v) {
            Ok(page) => {
                out.push(page);
                true
            }
            Err(e) => {
                failure = Some(StoreError::from(e));
                false
            }
        },
    )?;
    failure.map_or(Ok(out), Err)
}

/// `facts.source LIKE 'cli:extract-conversation-facts%'`: a row the conversation extractor wrote.
const CONVERSATION_FACTS_PREFIX: &str = "cli:extract-conversation-facts";

/// Whether a purge tombstone of the source covers the claim: `p.visibility = visibility`, subject
/// `'*'` or the claim's entity, or any subject for an unbacked name key, and the claim's hash.
fn purged_claim(
    read: &dyn KvRead,
    source_id: &str,
    visibility: &str,
    entity: Option<&str>,
    hash: &str,
) -> Result<bool> {
    match entity {
        Some(e) if !e.contains('/') && !live_page(read, source_id, e)? => {
            purge_hash_under(read, source_id, visibility, None, hash)
        }
        Some(e) => purge_hash_under(read, source_id, visibility, Some(e), hash),
        None => purge_hash_under(read, source_id, visibility, Some("*"), hash),
    }
}

/// Whether the source has a live page `slug`.
fn live_page(read: &dyn KvRead, source_id: &str, slug: &str) -> Result<bool> {
    if slug.contains('\0') {
        return Ok(false);
    }
    Ok(read_page(read, source_id, slug)?.is_some_and(|p| p.deleted_at_us.is_none()))
}

/// A `::uuid` argument in lower case.
fn uuid_arg(op: &str, name: &str, text: &str) -> Result<String> {
    if is_uuid(text) {
        Ok(text.to_lowercase())
    } else {
        Err(StoreError::invalid(format!(
            "{op}: invalid input syntax for type uuid: \"{text}\" ({name})"
        )))
    }
}

/// Every request row, in key order.
fn all_requests(read: &dyn KvRead) -> Result<Vec<RequestRecord>> {
    let mut out = Vec::new();
    let mut failure = None;
    scan_prefix(read, &[keys::REQUEST], false, &mut |_, v| {
        match serde_json::from_slice::<RequestRecord>(v) {
            Ok(r) => out.push(r),
            Err(e) => failure = Some(StoreError::from(e)),
        }
        failure.is_none()
    })?;
    failure.map_or(Ok(out), Err)
}

/// The request's `compacted` column (a natively admitted request has none: false).
fn compacted(r: &RequestRecord) -> bool {
    r.extra
        .get("compacted")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// `jsonb_array_elements(intent->'pages')`: none for a missing or null `pages`, an error for a
/// value that is not an array.
fn intent_pages<'a>(op: &str, r: &'a RequestRecord) -> Result<&'a [Value]> {
    match r.intent.as_object().and_then(|o| o.get("pages")) {
        None | Some(Value::Null) => Ok(&[]),
        Some(Value::Array(pages)) => Ok(pages),
        Some(_) => Err(StoreError::invalid(format!(
            "{op}: cannot extract elements from a scalar or object (intent pages)"
        ))),
    }
}

/// `p->>name` of a pages entry.
fn entry_text(entry: &Value, name: &str) -> Option<String> {
    entry
        .as_object()
        .and_then(|o| o.get(name))
        .and_then(jsonb_field_text)
}

/// `(text)::int`: Postgres's `int4in` (`pg_int`: blanks, sign, decimal, `0x`/`0o`/`0b` and `_` spellings, and the
/// 22003 range refusal), with the message Postgres gives.
fn int4_text(text: &str) -> Result<i64> {
    pg_int(text, 32, "integer")
}

impl Store {
    /// `findSpentConversationRequest(principalKind, principalId, requestId, digest)`.
    pub fn find_spent_conversation_request(&self, a: &SpentRequestArgs) -> Result<Value> {
        const OP: &str = "findSpentConversationRequest";
        let request_id = uuid_arg(OP, "requestId", &a.request_id)?;
        let read = self.read()?;
        let spent = all_requests(&*read)?.into_iter().find(|r| {
            r.principal_kind == a.principal_kind
                && r.principal_id == a.principal_id
                && r.request_id.to_lowercase() == request_id
                && (r.digest != a.digest || (compacted(r) && r.state != "committed"))
        });
        Ok(spent.map_or(Value::Null, |r| json!({ "request_id": r.request_id })))
    }

    /// `listConversationBatchRequests(principalKind, principalId, sourceId, anchorSlug)`.
    pub fn list_conversation_batch_requests(&self, a: &BatchRequestArgs) -> Result<Vec<Value>> {
        const OP: &str = "listConversationBatchRequests";
        let read = self.read()?;
        let mut rows: Vec<RequestRecord> = all_requests(&*read)?
            .into_iter()
            .filter(|r| {
                r.principal_kind == a.principal_kind
                    && r.principal_id == a.principal_id
                    && r.source_id == a.source_id
                    && r.slug == a.anchor_slug
                    && r.operation == "submit_job"
                    && r.state != "committed"
                    && !compacted(r)
            })
            .collect();
        rows.sort_by_key(|r| r.sequence);
        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let mut members = Vec::new();
            for p in intent_pages(OP, &r)? {
                let attempt = match entry_text(p, "attempt") {
                    Some(t) => json!(int4_text(&t)?),
                    None => Value::Null,
                };
                members
                    .push(json!({ "attempt": attempt, "generation": entry_text(p, "generation") }));
            }
            out.push(json!({
                "id": r.id,
                "request_id": r.request_id,
                "state": r.state,
                "error_code": r.error_code,
                "members": if members.is_empty() { Value::Null } else { Value::Array(members) },
            }));
        }
        Ok(out)
    }

    /// `readStoredConversationEntry(id, generation)`.
    pub fn read_stored_conversation_entry(&self, a: &StoredEntryArgs) -> Result<Value> {
        const OP: &str = "readStoredConversationEntry";
        let id = uuid_arg(OP, "id", &a.id)?;
        let read = self.read()?;
        let Some(r) = get_json::<RequestRecord>(&*read, &keys::request(&id))? else {
            return Ok(Value::Null);
        };
        if compacted(&r) {
            return Ok(Value::Null);
        }
        let entry = intent_pages(OP, &r)?
            .iter()
            .find(|p| entry_text(p, "generation").as_deref() == Some(a.generation.as_str()));
        Ok(entry.map_or(Value::Null, |p| jsonb_order(p.clone())))
    }

    /// `readPrincipalCounters(key)`.
    pub fn read_principal_counters(&self, a: &CounterArgs) -> Result<Value> {
        let read = self.read()?;
        Ok(read_counter(&*read, &a.key)?.map_or(Value::Null, |c| {
            json!({
                "outstanding_count": c.outstanding_count,
                "terminal_bytes": c.terminal_bytes,
                "lifetime_ids": c.lifetime_ids,
            })
        }))
    }

    /// `countConversationPagesToExtract(sourceId, pageTypes, force, excludeCron, allowJobs)`.
    pub fn count_conversation_pages_to_extract(&self, a: &PagesToExtractArgs) -> Result<i64> {
        if a.source_id.contains('\0') {
            return Ok(0);
        }
        let read = self.read()?;
        let mut n = 0;
        for page in source_pages(&*read, &a.source_id)? {
            if page.deleted_at_us.is_some() || !a.page_types.contains(&page.page_type) {
                continue;
            }
            if a.exclude_cron && cron_page_excluded(&page, &a.allow_jobs) {
                continue;
            }
            let done = !a.force
                && page_rows(&*read, &a.source_id, &page.slug)?
                    .iter()
                    .any(|f| {
                        (f.source == TERMINAL_SOURCE || f.source == NON_EXTRACTABLE_SOURCE)
                            && f.expired_at_us.is_none()
                    });
            if !done {
                n += 1;
            }
        }
        Ok(n)
    }

    /// `listMergedEntityAliases(sourceId, slugs)`.
    pub fn list_merged_entity_aliases(&self, a: &SourceSlugsArgs) -> Result<Vec<Value>> {
        let read = self.read()?;
        let mut seen = BTreeSet::new();
        let mut out = Vec::new();
        for alias in &a.slugs {
            if alias.contains('\0') || a.source_id.contains('\0') || !seen.insert(alias.as_str()) {
                continue;
            }
            let Some(record) = read_slug_alias(&*read, &a.source_id, alias)? else {
                continue;
            };
            if !live_page(&*read, &a.source_id, alias)?
                && live_page(&*read, &a.source_id, &record.canonical_slug)?
            {
                out.push(json!({ "alias_slug": alias, "canonical_slug": record.canonical_slug }));
            }
        }
        Ok(out)
    }

    /// `listActiveDerivedOwnerEntities(sourceId, slugs)`: the entity slugs among `slugs` with a live derived
    /// conversation row of the source, each once, in byte order.
    pub fn list_active_derived_owner_entities(&self, a: &SourceSlugsArgs) -> Result<Vec<String>> {
        if a.source_id.contains('\0') {
            return Ok(Vec::new());
        }
        let read = self.read()?;
        let now = self.env.now_micros();
        let mut out = BTreeSet::new();
        for slug in a.slugs.iter().filter(|s| !s.contains('\0')) {
            if out.contains(slug.as_str()) {
                continue;
            }
            if entity_rows(&*read, &a.source_id, slug)?
                .iter()
                .any(|row| row.active(now) && derived_row(row))
            {
                out.insert(slug.clone());
            }
        }
        Ok(out.into_iter().collect())
    }

    /// `listEntityHintPages(sourceId, slugs)`.
    pub fn list_entity_hint_pages(&self, a: &SourceSlugsArgs) -> Result<Vec<Value>> {
        if a.source_id.contains('\0') {
            return Ok(Vec::new());
        }
        let read = self.read()?;
        let mut seen = BTreeSet::new();
        let mut pages = Vec::new();
        for slug in &a.slugs {
            if slug.contains('\0') || !seen.insert(slug.as_str()) {
                continue;
            }
            if let Some(page) = read_page(&*read, &a.source_id, slug)?
                && page.deleted_at_us.is_none()
            {
                pages.push(page);
            }
        }
        pages.sort_by_key(|p| p.id);
        let mut out = Vec::with_capacity(pages.len());
        for p in pages {
            let folder_restricted = super::repair::folder_restricted(&*read, &p)?;
            out.push(json!({
                "slug": p.slug,
                "type": p.page_type,
                "retired": retired(&p.frontmatter),
                "frontmatter": jsonb_order(Value::Object(p.frontmatter.into_inner())),
                "folder_restricted": folder_restricted,
            }));
        }
        Ok(out)
    }

    /// `readRelinkSource(sourceId)`.
    pub fn read_relink_source(&self, a: &SourceArgs) -> Result<Value> {
        if a.source_id.contains('\0') {
            return Ok(Value::Null);
        }
        let read = self.read()?;
        Ok(read_source(&*read, &a.source_id)?.map_or(Value::Null, |s| {
            json!({
                "incarnation": s.incarnation,
                "archived": s.archived,
                "local_path": s.local_path,
                "kind": s.config.get("kind").and_then(jsonb_field_text),
            })
        }))
    }

    /// `readReextractOutcomeRow(sourceId, slug)`.
    pub fn read_reextract_outcome_row(&self, a: &ConversationPageArgs) -> Result<Value> {
        a.check("readReextractOutcomeRow")?;
        let read = self.read()?;
        let Some(page) = read_page(&*read, &a.source_id, &a.slug)? else {
            return Ok(Value::Null);
        };
        if page.deleted_at_us.is_some() {
            return Ok(Value::Null);
        }
        let newest = page_rows(&*read, &a.source_id, &a.slug)?
            .into_iter()
            .filter(|f| f.source == TERMINAL_SOURCE && f.expired_at_us.is_none())
            .max_by_key(|f| f.id);
        Ok(newest.map_or(Value::Null, |f| {
            json!({
                "id": f.id,
                "source_session": f.source_session.as_deref(),
                "hash": page.content_hash.unwrap_or_default(),
                "effective_date": page.effective_date_us.map(iso),
            })
        }))
    }

    /// `readConversationSlotValueHash(sourceId, entitySlug, dimension, validFrom)`.
    pub fn read_conversation_slot_value_hash(&self, a: &SlotValueArgs) -> Result<Value> {
        const OP: &str = "readConversationSlotValueHash";
        no_nul(
            OP,
            &[
                ("sourceId", &a.source_id),
                ("entitySlug", &a.entity_slug),
                ("dimension", &a.dimension),
            ],
        )?;
        let at = parse_iso(&a.valid_from).ok_or_else(|| {
            StoreError::invalid(format!(
                "{OP}: invalid input syntax for type timestamp with time zone: \"{}\"",
                a.valid_from
            ))
        })?;
        let read = self.read()?;
        let best = super::entity_rows(&*read, &a.source_id, &a.entity_slug)?
            .into_iter()
            .filter(|f| {
                f.dimension.as_deref() == Some(a.dimension.as_str())
                    && f.value_hash.is_some()
                    && f.expired_at_us.is_none()
                    && f.superseded_by.is_none()
                    && f.conversation_slot()
                    && f.at_us() <= at
            })
            .max_by_key(|f| (f.at_us(), f.id));
        Ok(best.map_or(Value::Null, |f| json!({ "value_hash": f.value_hash })))
    }

    /// `listPurgeTombstoneMatches(sourceId, claims)`.
    pub fn list_purge_tombstone_matches(&self, a: &TombstoneMatchArgs) -> Result<Vec<Value>> {
        let c = &a.claims;
        let len = c
            .facts
            .len()
            .max(c.visibilities.len())
            .max(c.entity_slugs.len())
            .max(c.sources.len());
        if a.source_id.contains('\0') {
            return Ok(Vec::new());
        }
        let at = |v: &[Option<String>], i: usize| v.get(i).cloned().flatten();
        if let Some(page) = &c.page {
            return self.list_page_tombstone_matches(a, page, len.max(page.valid_froms.len()));
        }
        let read = self.read()?;
        let matcher = WithdrawalMatcher::load(&*read)?;
        let mut out = Vec::new();
        for i in 0..len {
            let (Some(fact), Some(visibility)) = (at(&c.facts, i), at(&c.visibilities, i)) else {
                continue;
            };
            let source = at(&c.sources, i);
            // `NOT (source IN (...) AND fact IN (...))`: a NULL source makes a marker's test NULL,
            // which drops the claim as a true test does.
            if OUTCOME_MARKERS.contains(&fact.as_str())
                && source
                    .as_deref()
                    .is_none_or(|s| AUDIT_ROW_SOURCES.contains(&s))
            {
                continue;
            }
            let hash = matcher.current(&fact);
            let entity = at(&c.entity_slugs, i);
            if purged_claim(&*read, &a.source_id, &visibility, entity.as_deref(), &hash)? {
                out.push(json!({ "ord": i + 1 }));
            }
        }
        Ok(out)
    }

    /// `listPurgeTombstoneMatches` with the claims' page: one row per claim the outcome-marker
    /// test keeps, `{ ord, is_purged, is_superseded }`. Superseded: the page already holds an
    /// extractor fact with a successor, the same entity and `valid_from` (NULL equal to NULL), and
    /// the same fingerprint, at any visibility.
    fn list_page_tombstone_matches(
        &self,
        a: &TombstoneMatchArgs,
        page: &TombstonePage,
        len: usize,
    ) -> Result<Vec<Value>> {
        let c = &a.claims;
        let at = |v: &[Option<String>], i: usize| v.get(i).cloned().flatten();
        // `$7::timestamptz[]` casts every element before any row is read.
        let valid_froms = page
            .valid_froms
            .iter()
            .map(|v| match v {
                None => Ok(None),
                Some(text) => parse_iso(text).map(Some).ok_or_else(|| {
                    StoreError::invalid(format!(
                        "listPurgeTombstoneMatches: invalid input syntax for type timestamp with time zone: \"{text}\""
                    ))
                }),
            })
            .collect::<Result<Vec<Option<i64>>>>()?;
        if a.source_id.contains('\0') {
            return Ok(Vec::new());
        }
        let read = self.read()?;
        let matcher = WithdrawalMatcher::load(&*read)?;
        let superseded_rows: Vec<FactRecord> = if page.slug.contains('\0') {
            Vec::new()
        } else {
            super::page_rows(&*read, &a.source_id, &page.slug)?
                .into_iter()
                .filter(|f| {
                    f.source_markdown_slug.as_deref() == Some(page.slug.as_str())
                        && f.source.starts_with(CONVERSATION_FACTS_PREFIX)
                        && f.superseded_by.is_some()
                })
                .collect()
        };
        let mut out = Vec::new();
        for i in 0..len {
            let fact = at(&c.facts, i);
            let source = at(&c.sources, i);
            // `NOT (source IN (...) AND fact IN (...))` in three-valued logic: the row stays only
            // when the test is false; a NULL test drops it as a true one does.
            let source_in = source.as_deref().map(|s| AUDIT_ROW_SOURCES.contains(&s));
            let fact_in = fact.as_deref().map(|f| OUTCOME_MARKERS.contains(&f));
            if source_in != Some(false) && fact_in != Some(false) {
                continue;
            }
            let entity = at(&c.entity_slugs, i);
            let (is_purged, is_superseded) = match &fact {
                None => (false, false),
                Some(fact) => {
                    let hash = matcher.current(fact);
                    let purged = match at(&c.visibilities, i) {
                        Some(visibility) => purged_claim(
                            &*read,
                            &a.source_id,
                            &visibility,
                            entity.as_deref(),
                            &hash,
                        )?,
                        None => false,
                    };
                    let valid_from = valid_froms.get(i).copied().flatten();
                    let superseded = superseded_rows.iter().any(|f| {
                        f.entity_slug == entity
                            && f.valid_from() == valid_from
                            && matcher.current(&f.fact) == hash
                    });
                    (purged, superseded)
                }
            };
            out.push(
                json!({ "ord": i + 1, "is_purged": is_purged, "is_superseded": is_superseded }),
            );
        }
        Ok(out)
    }

    /// `findSameClaimFenceRow(sourceId, slug, fact, source)`.
    pub fn find_same_claim_fence_row(&self, a: &SameClaimArgs) -> Result<Value> {
        no_nul(
            "findSameClaimFenceRow",
            &[("sourceId", &a.source_id), ("slug", &a.slug)],
        )?;
        let Some(source) = a.source.as_deref() else {
            return Ok(Value::Null);
        };
        let read = self.read()?;
        let same = page_rows(&*read, &a.source_id, &a.slug)?
            .into_iter()
            .find(|f| {
                f.row_num.is_some()
                    && f.expired_at_us.is_none()
                    && f.fact == a.fact
                    && f.source == source
            });
        Ok(same.map_or(
            Value::Null,
            |f| json!({ "id": f.id, "visibility": f.visibility }),
        ))
    }

    /// `findOntologyTwin(sourceId, slug, factId)`.
    pub fn find_ontology_twin(&self, a: &OntologyTwinArgs) -> Result<Value> {
        const OP: &str = "findOntologyTwin";
        no_nul(OP, &[("sourceId", &a.source_id), ("slug", &a.slug)])?;
        let read = self.read()?;
        let Some(m) = fact_by_number(&*read, OP, "factId", a.fact_id)? else {
            return Ok(Value::Null);
        };
        let (Some(dimension), Some(hash)) = (m.dimension.as_deref(), m.value_hash.as_deref())
        else {
            return Ok(Value::Null);
        };
        if m.source_id != a.source_id {
            return Ok(Value::Null);
        }
        let twin = page_rows(&*read, &a.source_id, &a.slug)?
            .into_iter()
            .filter(|t| {
                t.id != m.id
                    && t.entity_slug.as_deref() == Some(a.slug.as_str())
                    && t.dimension.as_deref() == Some(dimension)
                    && t.value_hash.as_deref() == Some(hash)
                    && t.valid_from().is_some()
                    && t.valid_from_us == m.valid_from_us
            })
            .min_by_key(|t| (t.expired_at_us.is_some(), t.id));
        Ok(twin.map_or(Value::Null, |t| json!({ "id": t.id })))
    }

    /// `listUnbackedConversationRows(sourceId, slugs)`.
    pub fn list_unbacked_conversation_rows(&self, a: &SourceSlugsArgs) -> Result<Vec<Value>> {
        let read = self.read()?;
        let now = self.env.now_micros();
        let mut out = Vec::new();
        for row in conversation_page_rows(&*read, a)? {
            if row.active(now) && unbacked(&*read, &row)? {
                let mut v = relink_row(&row);
                v.insert("entity_slug".into(), json!(row.entity_slug));
                out.push(Value::Object(v));
            }
        }
        Ok(out)
    }

    /// `listUnlinkedConversationRows(sourceId, slugs)`.
    pub fn list_unlinked_conversation_rows(&self, a: &SourceSlugsArgs) -> Result<Vec<Value>> {
        let read = self.read()?;
        let now = self.env.now_micros();
        Ok(conversation_page_rows(&*read, a)?
            .into_iter()
            .filter(|row| row.entity_slug.is_none() && row.active(now) && !speaker_unknown(row))
            .map(|row| Value::Object(relink_row(&row)))
            .collect())
    }

    /// `listClearedRelinkedFacts(sourceId, slug, { candidates, activeScope })`.
    pub fn list_cleared_relinked_facts(&self, a: &ClearedRelinkedArgs) -> Result<Vec<Value>> {
        ConversationPageArgs {
            source_id: a.source_id.clone(),
            slug: a.slug.clone(),
        }
        .check("listClearedRelinkedFacts")?;
        let claims: Option<BTreeSet<&str>> = a
            .candidates
            .as_ref()
            .map(|c| c.iter().map(String::as_str).collect());
        let read = self.read()?;
        let mut retiring = Vec::new();
        let mut rest = Vec::new();
        for f in page_rows(&*read, &a.source_id, &a.slug)?.into_iter().rev() {
            if !f.conversation_slot()
                || claims
                    .as_ref()
                    .is_some_and(|c| !c.contains(f.fact.as_str()))
            {
                continue;
            }
            let (eligible, first) = match &a.active_scope {
                None if f.expired_at_us.is_none() => continue,
                None => (true, false),
                Some(scope) => (scope.eligible(&f), scope.retiring(&f)),
            };
            // `carried`: a relink had linked the row to an entity page that is still live.
            let entity = f.entity_slug.as_deref().unwrap_or_default();
            let carried = eligible && relinked(&f) && live_page(&*read, &a.source_id, entity)?;
            let row = json!({
                "fact": f.fact, "entity_slug": f.entity_slug, "context": f.context,
                "carried": carried,
            });
            if first {
                retiring.push(row)
            } else {
                rest.push(row)
            }
        }
        retiring.extend(rest);
        Ok(retiring)
    }

    /// `readFactContext(sourceId, id)`: `{ context }` of the fact `id` of the source, null for none.
    pub fn read_fact_context(&self, a: &FactContextArgs) -> Result<Value> {
        let id = super::bigint("readFactContext", "id", a.id)?;
        let read = self.read()?;
        let Ok(id) = u64::try_from(id) else {
            return Ok(Value::Null);
        };
        Ok(read_fact(&*read, id)?
            .filter(|f| f.source_id == a.source_id)
            .map_or(Value::Null, |f| json!({ "context": f.context })))
    }

    /// `countEmbeddedFactsAmong(sourceId, ids)`.
    pub fn count_embedded_facts_among(&self, a: &EmbeddedAmongArgs) -> Result<i64> {
        const OP: &str = "countEmbeddedFactsAmong";
        let mut ids = BTreeSet::new();
        for id in &a.ids {
            ids.insert(super::bigint(OP, "ids", *id)?);
        }
        let read = self.read()?;
        let mut n = 0;
        for id in ids {
            let Ok(id) = u64::try_from(id) else {
                continue;
            };
            if read_fact(&*read, id)?
                .is_some_and(|f| f.source_id == a.source_id && f.embedding.is_some())
            {
                n += 1;
            }
        }
        Ok(n)
    }
}

/// The derived conversation rows of the distinct pages `slugs`, by page slug (bytes) then id.
fn conversation_page_rows(read: &dyn KvRead, a: &SourceSlugsArgs) -> Result<Vec<FactRecord>> {
    let slugs: BTreeSet<&str> = a
        .slugs
        .iter()
        .map(String::as_str)
        .filter(|s| !s.contains('\0'))
        .collect();
    if a.source_id.contains('\0') {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for slug in slugs {
        out.extend(
            page_rows(read, &a.source_id, slug)?
                .into_iter()
                .filter(derived_row),
        );
    }
    Ok(out)
}

/// `{ id, fact, context, visibility, slug, attributed_to }` of a relink row.
fn relink_row(row: &FactRecord) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("id".into(), json!(row.id));
    m.insert("fact".into(), json!(row.fact));
    m.insert("context".into(), json!(row.context));
    m.insert("visibility".into(), json!(row.visibility));
    m.insert("slug".into(), json!(row.source_markdown_slug));
    m.insert("attributed_to".into(), json!(row.attributed_to));
    m
}

#[cfg(test)]
mod tests {
    #[test]
    fn an_attempt_reads_as_int4in_reads_it() {
        for (text, want) in [("\u{b}5", 5), ("1_000", 1000), ("0x10", 16), (" -3 ", -3)] {
            assert_eq!(super::int4_text(text).unwrap(), want, "{text:?}");
        }
        assert_eq!(
            super::int4_text("2147483648").unwrap_err().message,
            "value \"2147483648\" is out of range for type integer"
        );
        assert_eq!(
            super::int4_text("0b").unwrap_err().message,
            "invalid input syntax for type integer: \"0b\""
        );
    }

    use super::super::{InsertFactsArgs, NewFactInput};
    use super::*;
    use crate::sources::SourceInput;
    use crate::test_support::store;

    const EXTRACTOR: &str = "cli:extract-conversation-facts:v1";

    /// One fact row `(source_id, entity_slug, source, valid_until, expired_at)` on the page `meetings/one`.
    type Row<'a> = (&'a str, &'a str, &'a str, Option<&'a str>, Option<&'a str>);

    fn insert(store: &Store, rows: &[Row]) {
        for (source_id, entity, source, valid_until, expired_at) in rows {
            store
                .upsert_source(&SourceInput {
                    id: (*source_id).into(),
                    ..SourceInput::default()
                })
                .unwrap();
            store
                .insert_facts(&InsertFactsArgs {
                    rows: vec![NewFactInput {
                        fact: Some(format!("{entity} {source} {valid_until:?} {expired_at:?}")),
                        source: Some((*source).into()),
                        entity_slug: Some((*entity).into()),
                        valid_from: Some("2026-01-01T00:00:00.000Z".into()),
                        valid_until: valid_until.map(Into::into),
                        expired_at: expired_at.map(Into::into),
                        source_markdown_slug: Some("meetings/one".into()),
                        ..NewFactInput::default()
                    }],
                    source_id: (*source_id).into(),
                    delete_for_page_first: None,
                })
                .unwrap();
        }
    }

    fn active(store: &Store, source_id: &str, slugs: &[&str]) -> Vec<String> {
        store
            .list_active_derived_owner_entities(&SourceSlugsArgs {
                source_id: source_id.into(),
                slugs: slugs.iter().map(|s| (*s).into()).collect(),
            })
            .unwrap()
    }

    #[test]
    fn active_derived_owner_entities_keep_only_live_conversation_rows_of_the_source() {
        let store = store();
        insert(
            &store,
            &[
                ("default", "people/live", EXTRACTOR, None, None),
                (
                    "default",
                    "people/future",
                    EXTRACTOR,
                    Some("2999-01-01T00:00:00.000Z"),
                    None,
                ),
                (
                    "default",
                    "people/lapsed",
                    EXTRACTOR,
                    Some("2020-01-01T00:00:00.000Z"),
                    None,
                ),
                (
                    "default",
                    "people/expired",
                    EXTRACTOR,
                    None,
                    Some("2026-02-01T00:00:00.000Z"),
                ),
                (
                    "default",
                    "people/audit",
                    "cli:extract-conversation-facts:terminal:v2",
                    None,
                    None,
                ),
                (
                    "default",
                    "people/legacy-audit",
                    "cli:extract-conversation-facts:terminal",
                    None,
                    None,
                ),
                ("default", "people/typed", "mcp:put_fact", None, None),
                ("other", "people/elsewhere", EXTRACTOR, None, None),
            ],
        );
        let all = [
            "people/live",
            "people/future",
            "people/lapsed",
            "people/expired",
            "people/audit",
            "people/legacy-audit",
            "people/typed",
            "people/elsewhere",
            "people/nobody",
        ];
        assert_eq!(
            active(&store, "default", &all),
            ["people/future", "people/live"]
        );
        assert_eq!(active(&store, "other", &all), ["people/elsewhere"]);
        assert!(active(&store, "missing", &all).is_empty());
    }

    #[test]
    fn active_derived_owner_entities_name_each_slug_once_in_byte_order_and_only_those_asked() {
        let store = store();
        insert(
            &store,
            &[
                ("default", "people/b", EXTRACTOR, None, None),
                (
                    "default",
                    "people/b",
                    "cli:extract-conversation-facts:v2",
                    None,
                    None,
                ),
                ("default", "people/a", EXTRACTOR, None, None),
                ("default", "people/c", EXTRACTOR, None, None),
            ],
        );
        assert_eq!(
            active(
                &store,
                "default",
                &["people/b", "people/a", "people/b", "people/zz"]
            ),
            ["people/a", "people/b"]
        );
        assert!(active(&store, "default", &[]).is_empty());
        assert!(active(&store, "default", &["people/a\0"]).is_empty());
        assert!(active(&store, "de\0fault", &["people/a"]).is_empty());
    }

    fn fact(expired: bool, window: Option<Value>) -> FactRecord {
        FactRecord {
            expired_at_us: expired.then_some(1),
            source_window: window,
            ..FactRecord::default()
        }
    }

    fn win(n: i64) -> Value {
        json!({ "occurrence_id": 1, "window_ordinal": n, "window_text_sha": format!("sha{n}") })
    }

    #[test]
    fn an_active_scope_retires_and_hands_over_only_the_rows_it_names() {
        let (active, expired, w1, w2) = (
            fact(false, None),
            fact(true, None),
            fact(false, Some(win(1))),
            fact(false, Some(win(2))),
        );
        let none = RelinkCarryActiveScope::None;
        assert!(!none.retiring(&active) && !none.eligible(&active));
        assert!(!none.retiring(&expired) && none.eligible(&expired));
        let all = RelinkCarryActiveScope::All;
        assert!(all.retiring(&active) && all.eligible(&active));
        assert!(!all.retiring(&expired) && all.eligible(&expired));
        let replace = RelinkCarryActiveScope::Windows {
            replace: vec!["1:1:sha1".into()],
            live: None,
        };
        assert!(replace.retiring(&w1) && replace.eligible(&w1));
        assert!(!replace.retiring(&w2) && !replace.eligible(&w2));
        assert!(
            !replace.retiring(&active),
            "an unanchored row is not replaced"
        );
        let live = RelinkCarryActiveScope::Windows {
            replace: vec![],
            live: Some(vec!["1:2:sha2".into()]),
        };
        assert!(
            live.retiring(&w1) && !live.retiring(&w2),
            "a row outside the live windows retires"
        );
        assert!(
            live.retiring(&active),
            "an unanchored row is outside every live window"
        );
        assert!(live.eligible(&expired) && !live.eligible(&w2));
    }

    #[test]
    fn a_page_head_reads_a_reserved_raw_value_key_as_plain_frontmatter() {
        let record = br#"{"slug":"conversations/a","type":"conversation","frontmatter":{"aux":{"$serde_json::private::RawValue":{"inner":1}}}}"#;
        let page: PageHead = serde_json::from_slice(record).expect("plain frontmatter decodes");
        assert_eq!(
            page.frontmatter["aux"],
            serde_json::json!({"$serde_json::private::RawValue": {"inner": 1}})
        );
    }

    fn head(slug: &str, frontmatter: Value) -> PageHead {
        PageHead {
            slug: slug.into(),
            page_type: "note".into(),
            deleted_at_us: None,
            frontmatter: frontmatter.as_object().cloned().unwrap_or_default(),
        }
    }

    #[test]
    fn cron_slug_labels_split_the_hash_and_the_part_off_the_end() {
        let day = "conversations/openclaw/2026-05-01/cron-";
        let label = |tail: &str| cron_slug_label(&format!("{day}{tail}")).map(str::to_string);
        assert_eq!(label("nightly-sync-0123abcd"), Some("nightly-sync".into()));
        assert_eq!(
            label("nightly-sync-0123abcd-p12"),
            Some("nightly-sync".into())
        );
        assert_eq!(label("a-b-0123abcd-0123abcd"), Some("a-b-0123abcd".into()));
        assert_eq!(label("0123abcd"), None);
        assert_eq!(label("x-0123ABCD"), None);
        assert_eq!(label("x-0123abcd-p"), None);
        assert_eq!(label("x-0123abcd/y"), None);
        assert_eq!(label("x-0123abcde"), None);
        assert_eq!(
            cron_slug_label("conversations/openclaw/2026-5-01/cron-x-0123abcd"),
            None
        );
        assert_eq!(
            cron_slug_label("conversations/claude/2026-05-01/cron-x-0123abcd"),
            None
        );
    }

    #[test]
    fn cron_job_names_normalize_like_the_sql() {
        assert_eq!(norm_cron_job("  Nightly  Sync!! "), "nightly-sync");
        assert_eq!(norm_cron_job("--A__b.c--"), "a__b.c");
        assert_eq!(norm_cron_job("???"), "");
    }

    #[test]
    fn cron_pages_are_excluded_unless_their_job_is_allowed() {
        let archive = |extra: Value| {
            let mut a = json!({ "harness": "openclaw" });
            a.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            json!({ "transcript_archive": a })
        };
        let allow = vec!["nightly-sync".to_string()];
        let slug = "conversations/openclaw/2026-05-01/cron-nightly-sync-0123abcd";
        // A cron_job names the job; an allowed one stays, another goes.
        assert!(!cron_page_excluded(
            &head(
                "conversations/x",
                archive(json!({ "cron_job": "Nightly Sync" }))
            ),
            &allow
        ));
        assert!(cron_page_excluded(
            &head("conversations/x", archive(json!({ "cron_job": "other" }))),
            &allow
        ));
        // No cron_job: the slug label decides.
        assert!(!cron_page_excluded(&head(slug, archive(json!({}))), &allow));
        assert!(cron_page_excluded(&head(slug, archive(json!({}))), &[]));
        // A cron page with no archive harness (none at all, an archive without one, or a null one) is judged like an
        // openclaw one: the SQL's unknown comparison drops it unless its job is allowed.
        assert!(cron_page_excluded(&head(slug, json!({})), &[]));
        assert!(cron_page_excluded(
            &head(slug, json!({ "transcript_archive": {} })),
            &[]
        ));
        assert!(cron_page_excluded(
            &head(slug, json!({ "transcript_archive": { "harness": null } })),
            &[]
        ));
        assert!(!cron_page_excluded(&head(slug, json!({})), &allow));
        assert!(cron_page_excluded(
            &head(
                "conversations/x",
                json!({ "transcript_archive": { "cron_job": "other" } })
            ),
            &allow
        ));
        assert!(!cron_page_excluded(
            &head(
                "conversations/x",
                json!({ "transcript_archive": { "cron_job": "Nightly Sync" } })
            ),
            &allow
        ));
        // A page that is no cron page stays whatever its harness.
        assert!(!cron_page_excluded(
            &head("conversations/openclaw/2026-05-01/chat", json!({})),
            &[]
        ));
        // A cron_job whose name normalizes to nothing is not allowed by the slug label.
        assert!(cron_page_excluded(
            &head(slug, archive(json!({ "cron_job": "???" }))),
            &allow
        ));
        // Another harness, or a page that is no cron page, stays.
        assert!(!cron_page_excluded(
            &head(
                slug,
                json!({ "transcript_archive": { "harness": "claude" } })
            ),
            &[]
        ));
        assert!(!cron_page_excluded(
            &head("conversations/openclaw/2026-05-01/chat", archive(json!({}))),
            &[]
        ));
        // A label over 22 characters is never allowed by slug.
        let long = "conversations/openclaw/2026-05-01/cron-abcdefghijklmnopqrstuvw-0123abcd";
        assert!(cron_page_excluded(
            &head(long, archive(json!({}))),
            &["abcdefghijklmnopqrstuvw".to_string()]
        ));
    }

    #[test]
    fn a_fact_context_reads_by_source_and_id() {
        let store = store();
        store
            .upsert_source(&SourceInput {
                id: "default".into(),
                ..SourceInput::default()
            })
            .unwrap();
        let inserted = store
            .insert_facts(&InsertFactsArgs {
                rows: vec![NewFactInput {
                    fact: Some("a claim".into()),
                    source: Some(EXTRACTOR.into()),
                    context: Some("a context".into()),
                    source_markdown_slug: Some("meetings/one".into()),
                    ..NewFactInput::default()
                }],
                source_id: "default".into(),
                delete_for_page_first: None,
            })
            .unwrap();
        let id = inserted["ids"][0].as_f64().unwrap();
        let read = |source_id: &str, id: f64| {
            store
                .read_fact_context(&FactContextArgs {
                    source_id: source_id.into(),
                    id,
                })
                .unwrap()
        };
        assert_eq!(read("default", id), json!({ "context": "a context" }));
        assert_eq!(read("other", id), Value::Null);
        assert_eq!(read("default", id + 1000.0), Value::Null);
    }
}
