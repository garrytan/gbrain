//! Page write guards: the reads and writes a page write runs around the page row to check and
//! record its origin, stamp its ingest provenance, seal an import's closing chunker version, read
//! the body a valid-time advisory compares, and probe segment storage (the TypeScript
//! `engine-sql/write-guards.ts`).
//!
//! Members: readPageOrigin, listRevivalPages, listOriginClaims, bindPageOrigin, stampPageIngest, sealImportedPage,
//! readLivePageBody, readPageIndexingState, readInlinePageRegions, readStoredPageTier, hasSegmentStorage,
//! detachPageOrigin, readPageDatabaseOnlyReason, listUnboundSourcePages, bumpPageKnowledgeRevision,
//! removePageFrontmatterKeys, setPageType.
//!
//! Locks: PGLite takes an advisory lock per origin spelling before it lists the claims, so two
//! writes of one file queue. `listOriginClaims` takes none: the locks are skipped while explicit
//! transactions hold the writer (`serialized_transactions`), which it asserts when asked for `lock_keys`.
//!
//! Keys: this family adds none. It reads and writes page records through `pages.rs` (the page
//! key, the id key and the origin key `o`) and the search timeline record, and it reads the
//! prefixes of the segment-text and staging records under `keys::PAGE_BODY`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::env::{iso, parse_iso};
use crate::kv::{KvRead, scan_prefix};
use crate::pages::{
    PageRecord, PageText, assert_origin_unclaimed, claimed_origin, origin_key, read_page,
    read_page_by_id, record_search_timeline, write_page,
};
use crate::{Result, Store, StoreError, keys};

/// `readLivePageByPath({ sourceId, path })`: the live page of the source that records `path`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct PageByPathArgs {
    pub source_id: String,
    pub path: String,
}

/// Which page: by id within the source when `page_id` is given, else by slug.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageOriginTarget {
    pub source_id: String,
    #[serde(default)]
    pub page_id: Option<u64>,
    #[serde(default)]
    pub slug: Option<String>,
}

/// `bindPageOrigin`'s target and the origin it records.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageOriginBind {
    #[serde(flatten)]
    pub target: PageOriginTarget,
    pub source_path: String,
    /// Change only a page that records no origin yet.
    #[serde(default)]
    pub only_if_unset: bool,
    /// Change only a live page.
    #[serde(default)]
    pub live_only: bool,
}

/// `listOriginClaims` options. `lock_keys` are the advisory locks PGLite takes; the store takes none.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OriginClaimOptions {
    #[serde(default)]
    pub lock_keys: Vec<String>,
    #[serde(default)]
    pub exclude_page_id: Option<i64>,
}

/// `stampPageIngest`'s provenance. `ingested_at` is an ISO time (`Date#toISOString`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageIngestStamp {
    pub source_id: String,
    pub source_kind: Option<String>,
    pub ingested_via: Option<String>,
    pub ingested_at: Option<String>,
    /// The page already has an `ingested_at`: it stays exactly as stored (GST-4056).
    #[serde(default)]
    pub keep_ingested_at: bool,
}

/// `sealImportedPage`'s seal: the page's revision when the caller read it live (null: none), the
/// sanitized timeline the page keyword vector reads, and the chunker version the import deferred.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedPageSeal {
    pub source_id: String,
    pub revision: Option<String>,
    #[serde(default)]
    pub timeline_text: String,
    pub chunker_version: i16,
}

/// The page an origin check is about, as PGLite's `SELECT id, slug, source_path, deleted_at`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PageOriginRow {
    pub id: u64,
    pub slug: String,
    pub source_path: Option<String>,
    pub deleted_at: Option<String>,
}

/// A live page that records one of the asked-for origin spellings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OriginClaimRow {
    pub slug: String,
    pub source_path: String,
}

/// A live page's body columns, as PGLite's `SELECT frontmatter, compiled_truth, timeline,
/// body_storage, content_hash`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LivePageBodyRow {
    pub frontmatter: Map<String, Value>,
    pub compiled_truth: Option<String>,
    pub timeline: Option<String>,
    pub body_storage: &'static str,
    pub content_hash: Option<String>,
}

/// What a text projection is keyed on, as PGLite's `SELECT chunker_version,corpus_generation`
/// and `SELECT page_kind` of one page row.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PageIndexingState {
    pub chunker_version: Option<i16>,
    pub corpus_generation: Option<String>,
    pub page_kind: String,
}

/// A page's stored body columns, as PGLite's `SELECT compiled_truth, timeline FROM pages WHERE
/// id=$1`: `None` for a column the page does not store inline (a segmented shell).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InlinePageRegions {
    pub compiled_truth: Option<String>,
    pub timeline: Option<String>,
}

/// The id and the sealed page of `sealImportedPage`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SealedPage {
    pub id: u64,
}

/// Key kinds of the page-body family (`page_body.rs`) whose records exist only on a brain that
/// stores segmented bodies: a segment text and a body staging. They must stay equal to the kinds
/// `page_body.rs` defines under `keys::PAGE_BODY`.
const SEGMENT_TEXT_KIND: u8 = 0x01;
const BODY_STAGING_KIND: u8 = 0x03;

fn find_page(read: &dyn KvRead, target: &PageOriginTarget) -> Result<Option<PageRecord>> {
    match (target.page_id, target.slug.as_deref()) {
        (Some(id), _) => Ok(read_page_by_id(read, id)?.filter(|p| p.source_id == target.source_id)),
        (None, Some(slug)) => read_page(read, &target.source_id, slug),
        (None, None) => Ok(None),
    }
}

/// The live pages of `source_id` other than page `except` that record `spelling`.
fn claims_of(
    read: &dyn KvRead,
    source_id: &str,
    spelling: &str,
    except: Option<u64>,
    out: &mut Vec<PageRecord>,
) -> Result<()> {
    let wanted = origin_key(spelling);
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
    for id in ids.into_iter().filter(|id| Some(*id) != except) {
        if out.iter().any(|p| p.id == id) {
            continue;
        }
        if let Some(page) = read_page_by_id(read, id)?
            && page.source_id == source_id
            && claimed_origin(&page).as_deref() == Some(wanted.as_str())
        {
            out.push(page);
        }
    }
    Ok(())
}

/// One `listUnboundSourcePages` row (`UnboundSourcePageRow`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct UnboundSourcePageRow {
    pub source_id: String,
    pub pages: i64,
    pub bound: bool,
    pub local_path: Option<String>,
}

impl Store {
    /// `readPageOrigin(target)`: the page `target` names, live or a tombstone, or `None` when
    /// there is none or the target names neither an id nor a slug.
    pub fn read_page_origin(&self, target: &PageOriginTarget) -> Result<Option<PageOriginRow>> {
        let read = self.read()?;
        Ok(find_page(&*read, target)?.map(|page| PageOriginRow {
            id: page.id,
            slug: page.slug,
            source_path: page.source_path,
            deleted_at: page.deleted_at_us.map(iso),
        }))
    }

    /// `listRevivalPages(slug, sourceId)`: `{ id, source_id }` of each soft-deleted page with `slug`
    /// (of `source_id` only when given), the pages a restore of `slug` would revive, by source id in
    /// byte order.
    pub fn list_revival_pages(&self, slug: &str, source_id: Option<&str>) -> Result<Vec<Value>> {
        let read = self.read()?;
        let mut sources: Vec<String> = match source_id {
            Some(id) => vec![id.to_owned()],
            None => crate::sources::all_sources(&*read)?
                .into_iter()
                .map(|s| s.id)
                .collect(),
        };
        sources.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
        let mut out = Vec::new();
        for source in sources {
            if let Some(page) = read_page(&*read, &source, slug)?
                && page.deleted_at_us.is_some()
            {
                out.push(serde_json::json!({ "id": page.id, "source_id": page.source_id }));
            }
        }
        Ok(out)
    }

    /// `listOriginClaims(sourceId, spellings, opts)`: the live pages of the source that record any
    /// of `spellings`, other than page `exclude_page_id`, in slug order. An empty origin is never a
    /// claim (no page indexes one), and no caller asks for it.
    /// In multi-user mode it passes through its row in `lock_skips::MULTIUSER_PROVEN` (read set, `list_origin_claims_refuses_when_another_page_claims_the_file`): a concurrent writer of what the lock protected refuses the commit `write_conflict`.
    pub fn list_origin_claims(
        &self,
        source_id: &str,
        spellings: &[String],
        opts: &OriginClaimOptions,
    ) -> Result<Vec<OriginClaimRow>> {
        if !opts.lock_keys.is_empty() {
            self.assert_serialized_transactions("listOriginClaims")?;
        }
        let read = self.read()?;
        let except = opts.exclude_page_id.and_then(|id| u64::try_from(id).ok());
        let mut pages = Vec::new();
        for spelling in spellings.iter().filter(|s| !s.is_empty()) {
            claims_of(&*read, source_id, spelling, except, &mut pages)?;
        }
        let mut rows: Vec<OriginClaimRow> = pages
            .into_iter()
            .filter_map(|page| {
                page.source_path.map(|source_path| OriginClaimRow {
                    slug: page.slug,
                    source_path,
                })
            })
            .collect();
        rows.sort_by(|a, b| a.slug.cmp(&b.slug));
        Ok(rows)
    }

    /// `readLivePageByPath(sourceId, path)`: `{ id, slug }` of the live page of the source that records `path`, the
    /// lowest id when two do not (the SQL's `ORDER BY id LIMIT 1`; the live-origin index keeps one), or `None`. An
    /// empty path is never an origin.
    pub fn read_live_page_by_path(&self, a: &PageByPathArgs) -> Result<Option<Value>> {
        let read = self.read()?;
        let mut pages = Vec::new();
        if !a.path.is_empty() && !a.source_id.contains('\0') && !a.path.contains('\0') {
            claims_of(&*read, &a.source_id, &a.path, None, &mut pages)?;
        }
        pages.sort_by_key(|p| p.id);
        Ok(pages
            .into_iter()
            .next()
            .map(|p| serde_json::json!({ "id": p.id, "slug": p.slug })))
    }

    /// `bindPageOrigin(bind)`: records `source_path` on the page the bind names when it records a
    /// different origin (`only_if_unset`: none at all) and, with `live_only`, is live. Returns the
    /// number of pages changed, 0 or 1. A live page may not take an origin another live page of
    /// the source records (`origin_claimed`), as PGLite's `pages_live_origin_key` refuses it.
    /// A page that then records `source_path` drops an `origin_twin` database-only marker, also
    /// when its origin did not change, as PGLite's second statement does.
    pub fn bind_page_origin(&self, bind: &PageOriginBind) -> Result<u64> {
        self.write(|tx| {
            let Some(mut page) = find_page(&*tx, &bind.target)? else {
                return Ok(0);
            };
            let unchanged = if bind.only_if_unset {
                page.source_path.is_some()
            } else {
                page.source_path.as_deref() == Some(bind.source_path.as_str())
            };
            let changed = !(unchanged || (bind.live_only && page.deleted_at_us.is_some()));
            if changed {
                if page.deleted_at_us.is_none() {
                    assert_origin_unclaimed(
                        &*tx,
                        &page.source_id,
                        &page.slug,
                        Some(&page),
                        Some(&bind.source_path),
                    )?;
                }
                page.source_path = Some(bind.source_path.clone());
            }
            let clears = page.source_path.as_deref() == Some(bind.source_path.as_str())
                && page.database_only_reason.as_deref() == Some("origin_twin");
            if clears {
                page.database_only_reason = None;
            }
            if changed || clears {
                write_page(tx, &page)?;
            }
            Ok(u64::from(changed))
        })
    }

    /// `stampPageIngest(slug, stamp)`: sets the page's source kind, ingest channel and ingest time,
    /// live or a tombstone. A missing page changes nothing.
    pub fn stamp_page_ingest(&self, slug: &str, stamp: &PageIngestStamp) -> Result<()> {
        let ingested_at_us = match stamp.ingested_at.as_deref() {
            None => None,
            Some(text) => Some(parse_iso(text).ok_or_else(|| {
                StoreError::invalid(format!(
                    "stampPageIngest ingestedAt is not an ISO time: {text}"
                ))
            })?),
        };
        self.write(|tx| {
            let Some(mut page) = read_page(&*tx, &stamp.source_id, slug)? else {
                return Ok(());
            };
            page.source_kind = stamp.source_kind.clone();
            page.ingested_via = stamp.ingested_via.clone();
            if !(stamp.keep_ingested_at && page.ingested_at_us.is_some()) {
                page.ingested_at_us = ingested_at_us;
            }
            write_page(tx, &page)
        })
    }

    /// `sealImportedPage(slug, seal)`: stamps the chunker version and, when `seal.revision` is the
    /// page's revision, seals its text projection at that revision with the timeline the keyword
    /// vector reads. Returns the page id, or `None` when there is no such page.
    pub fn seal_imported_page(
        &self,
        slug: &str,
        seal: &ImportedPageSeal,
    ) -> Result<Option<SealedPage>> {
        self.write(|tx| {
            let Some(mut page) = read_page(&*tx, &seal.source_id, slug)? else {
                return Ok(None);
            };
            page.chunker_version = Some(seal.chunker_version);
            let current = seal.revision.as_deref() == Some(page.knowledge_revision.as_str());
            if current {
                page.text_projection_revision = Some(page.knowledge_revision.clone());
            }
            write_page(tx, &page)?;
            if current {
                record_search_timeline(
                    tx,
                    page.id,
                    &page.knowledge_revision,
                    &page.title,
                    &seal.timeline_text,
                )?;
            }
            Ok(Some(SealedPage { id: page.id }))
        })
    }

    /// `readLivePageBody(slug, { sourceId })`: the live page's frontmatter, body columns, body
    /// storage and content hash, or `None` when the page is absent or a tombstone. NULL body
    /// columns mean a segmented shell (`PageText`), so the storage reads `segmented` then.
    pub fn read_live_page_body(
        &self,
        slug: &str,
        source_id: &str,
    ) -> Result<Option<LivePageBodyRow>> {
        let read = self.read()?;
        Ok(read_page(&*read, source_id, slug)?
            .filter(|page| page.deleted_at_us.is_none())
            .map(|page| {
                let segmented = page.compiled_truth.is_null() && page.timeline.is_null();
                LivePageBodyRow {
                    frontmatter: page.frontmatter.into_inner(),
                    compiled_truth: text_of(&page.compiled_truth),
                    timeline: text_of(&page.timeline),
                    body_storage: if segmented { "segmented" } else { "inline" },
                    content_hash: page.content_hash,
                }
            }))
    }

    /// `readPageIndexingState(pageId)`: the page's stored chunker version, corpus generation and
    /// page kind, live or a tombstone, or `None` when no page has the id.
    pub fn read_page_indexing_state(&self, page_id: u64) -> Result<Option<PageIndexingState>> {
        let read = self.read()?;
        let Some(page) = read_page_by_id(&*read, page_id)? else {
            return Ok(None);
        };
        Ok(Some(PageIndexingState {
            chunker_version: page.chunker_version,
            corpus_generation: crate::aliases::corpus_generation(&*read, page.id)?,
            page_kind: page.page_kind,
        }))
    }

    /// `readInlinePageRegions(pageId)`: the body columns of page `page_id`, live or a tombstone,
    /// or `None` when no page has the id. The append path reads them raw, as PGLite does.
    pub fn read_inline_page_regions(&self, page_id: u64) -> Result<Option<InlinePageRegions>> {
        let read = self.read()?;
        Ok(
            read_page_by_id(&*read, page_id)?.map(|page| InlinePageRegions {
                compiled_truth: text_of(&page.compiled_truth),
                timeline: text_of(&page.timeline),
            }),
        )
    }

    /// `readStoredPageTier(sourceId, slug)`: the page's stored `trust_tier`, live or a tombstone, or
    /// `None` without a page. A record that stores no tier reads `unknown`, the column default; the
    /// value is returned as stored, as PGLite's raw column read is.
    pub fn read_stored_page_tier(&self, source_id: &str, slug: &str) -> Result<Option<String>> {
        let read = self.read()?;
        Ok(read_page(&*read, source_id, slug)?
            .map(|page| page.trust_tier.unwrap_or_else(|| "unknown".to_owned())))
    }

    /// `detachPageOrigin(pageId, reason)`: the page forgets its recorded file (`source_path` and
    /// `source_uri`) and records `reason` as why it is database-only, live or a tombstone. The
    /// knowledge revision stays, as PGLite's revision trigger reads none of the three columns.
    pub fn detach_page_origin(&self, page_id: u64, reason: &str) -> Result<()> {
        self.write(|tx| {
            let Some(mut page) = read_page_by_id(&*tx, page_id)? else {
                return Ok(());
            };
            page.source_path = None;
            page.source_uri = None;
            page.database_only_reason = Some(reason.to_owned());
            write_page(tx, &page)
        })
    }

    /// `readPageDatabaseOnlyReason(sourceId, slug)`: the page's database-only marker, live or a
    /// tombstone; `None` without one or without a page.
    pub fn read_page_database_only_reason(
        &self,
        source_id: &str,
        slug: &str,
    ) -> Result<Option<String>> {
        let read = self.read()?;
        Ok(read_page(&*read, source_id, slug)?.and_then(|page| page.database_only_reason))
    }

    /// `listUnboundSourcePages()`: per source with live pages written database-only to an unbound source
    /// (`database_only_reason = 'unbound_source'`, no file path or uri once edge whitespace is trimmed), how many,
    /// whether the source holds a worktree binding at its incarnation, and its local path (for `default` with none,
    /// the `sync.repo_path` setting). By source id in byte order, as `ORDER BY p.source_id COLLATE "C"`.
    pub fn list_unbound_source_pages(&self) -> Result<Vec<UnboundSourcePageRow>> {
        let read = self.read()?;
        let blank = |v: &Option<String>| {
            v.as_deref()
                .is_none_or(|t| t.trim_matches(crate::facts::privacy::EDGE_SPACE).is_empty())
        };
        let mut counts: std::collections::BTreeMap<String, i64> = std::collections::BTreeMap::new();
        for page in crate::pages::all_pages(&*read)? {
            if page.deleted_at_us.is_none()
                && page.database_only_reason.as_deref() == Some("unbound_source")
                && blank(&page.source_path)
                && blank(&page.source_uri)
            {
                *counts.entry(page.source_id).or_insert(0) += 1;
            }
        }
        let mut rows = Vec::new();
        for (source_id, pages) in counts {
            let source = crate::sources::read_source(&*read, &source_id)?;
            let local_path = match source.and_then(|s| s.local_path) {
                Some(path) => Some(path),
                None if source_id == crate::sources::DEFAULT_SOURCE => {
                    crate::config::read_config(&*read, "sync.repo_path")?
                }
                None => None,
            };
            rows.push(UnboundSourcePageRow {
                bound: crate::persistence::is_source_claimed(&*read, &source_id)?,
                source_id,
                pages,
                local_path,
            });
        }
        Ok(rows)
    }

    /// `bumpPageKnowledgeRevision(pageId)`: a new knowledge revision for the page, live or a
    /// tombstone, which clears its text projection seal as PGLite's revision trigger does.
    pub fn bump_page_knowledge_revision(&self, page_id: u64) -> Result<()> {
        self.write(|tx| {
            let Some(mut page) = read_page_by_id(&*tx, page_id)? else {
                return Ok(());
            };
            page.knowledge_revision = self.env.new_uuid();
            page.text_projection_revision = None;
            write_page(tx, &page)
        })
    }

    /// `removePageFrontmatterKeys(sourceId, pageId, keys)`: removes `keys` from the frontmatter of
    /// the live page of the source. Only a page that held one of them changes, and it takes a new
    /// knowledge revision, as the revision trigger reads the frontmatter.
    pub fn remove_page_frontmatter_keys(
        &self,
        source_id: &str,
        page_id: u64,
        keys: &[String],
    ) -> Result<()> {
        self.write(|tx| {
            let Some(mut page) = read_page_by_id(&*tx, page_id)? else {
                return Ok(());
            };
            if page.source_id != source_id
                || page.deleted_at_us.is_some()
                || !keys.iter().any(|k| page.frontmatter.contains_key(k))
            {
                return Ok(());
            }
            page.frontmatter.retain(|k, _| !keys.contains(k));
            page.knowledge_revision = self.env.new_uuid();
            page.text_projection_revision = None;
            write_page(tx, &page)
        })
    }

    /// `setPageType(sourceId, slug, type)`: the page's type, live or a tombstone. A changed type
    /// takes a new knowledge revision, as the revision trigger reads the type.
    pub fn set_page_type(&self, source_id: &str, slug: &str, page_type: &str) -> Result<()> {
        self.write(|tx| {
            let Some(mut page) = read_page(&*tx, source_id, slug)? else {
                return Ok(());
            };
            if page.page_type == page_type {
                return Ok(());
            }
            page.page_type = page_type.to_owned();
            page.knowledge_revision = self.env.new_uuid();
            page.text_projection_revision = None;
            write_page(tx, &page)
        })
    }

    /// `hasSegmentStorage()`: whether any segment text or body staging is stored.
    pub fn has_segment_storage(&self) -> Result<bool> {
        let read = self.read()?;
        let mut present = false;
        for kind in [SEGMENT_TEXT_KIND, BODY_STAGING_KIND] {
            scan_prefix(&*read, &[keys::PAGE_BODY, kind], false, &mut |_, _| {
                present = true;
                false
            })?;
            if present {
                break;
            }
        }
        Ok(present)
    }
}

fn text_of(text: &PageText) -> Option<String> {
    text.as_deref().map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::pages::{PageInput, PutPageOptions, search_timeline};

    #[test]
    fn a_seal_at_the_current_revision_records_the_search_timeline_and_a_stale_one_does_not() {
        let store = crate::test_support::store();
        let input: PageInput = serde_json::from_value(
            json!({"type": "note", "title": "Sealed", "compiled_truth": "Body.", "timeline": "- 2026: x"}),
        )
        .unwrap();
        store
            .put_page("notes/sealed", &input, &PutPageOptions::default())
            .unwrap();
        let page = read_page(&*store.read().unwrap(), "default", "notes/sealed")
            .unwrap()
            .unwrap();
        let seal = |revision: &str| ImportedPageSeal {
            source_id: "default".into(),
            revision: Some(revision.into()),
            timeline_text: "- 2026: x".into(),
            chunker_version: 4,
        };
        let stale = store
            .seal_imported_page(
                "notes/sealed",
                &seal("f0000000-0000-4000-8000-0000000000f1"),
            )
            .unwrap();
        assert_eq!(stale, Some(SealedPage { id: page.id }));
        assert_eq!(
            search_timeline(&*store.read().unwrap(), page.id).unwrap(),
            None
        );
        store
            .seal_imported_page("notes/sealed", &seal(&page.knowledge_revision))
            .unwrap();
        let read = store.read().unwrap();
        let sealed = read_page(&*read, "default", "notes/sealed")
            .unwrap()
            .unwrap();
        assert_eq!(sealed.chunker_version, Some(4));
        assert_eq!(
            sealed.text_projection_revision.as_deref(),
            Some(page.knowledge_revision.as_str())
        );
        let timeline = search_timeline(&*read, page.id).unwrap().unwrap();
        assert_eq!(
            (timeline.revision.as_str(), timeline.timeline.as_str()),
            (page.knowledge_revision.as_str(), "- 2026: x")
        );
    }

    #[test]
    fn segment_storage_is_any_segment_text_or_body_staging_record() {
        let store = crate::test_support::store();
        assert!(!store.has_segment_storage().unwrap());
        store
            .write(|tx| tx.put(&[keys::PAGE_BODY, 0x02, 1], b"manifest"))
            .unwrap();
        assert!(
            !store.has_segment_storage().unwrap(),
            "a manifest alone is not segment storage"
        );
        store
            .write(|tx| tx.put(&[keys::PAGE_BODY, BODY_STAGING_KIND, 1], b"staging"))
            .unwrap();
        assert!(store.has_segment_storage().unwrap());
    }
}
