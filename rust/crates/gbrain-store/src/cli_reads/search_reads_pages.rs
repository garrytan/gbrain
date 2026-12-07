//! The page reads of hybrid search's ranking stage: the bare-slug suffix lookup, the generated pages
//! among a set of ids, the live page ids at (source, slug) refs and the twin reads of collapse and get_page
//! (the pages at one slug, and the source freshness of a set of page ids). PGLite and Postgres run the SQL in
//! `src/core/engine-sql/search-reads.ts` (`slugsEndingIn`, `generatedPagesIn`, `livePageIdsAt`,
//! `readPageTwinCandidates`, `readPageTwinMeta`); these answer the same rows from the store's page records
//! (rust/docs/store/cli-reads-search-pages.md).
//!
//! `generatedPagesIn` has no `deleted_at` or source filter in SQL: it reads soft-deleted pages and
//! pages of any source too.
//!
//! Keys: none of its own. It reads the page records (`P`) and the page id keys (`I`).

use crate::env::iso;
use crate::error::{Result, StoreError};
use crate::facts::{OwnerOnlyCache, PrivacyPolicy};
use crate::generations::page_marked;
use crate::kv::scan_prefix;
use crate::pages::{PageRecord, read_page, read_page_by_id};
use crate::sources::{SourceRecord, all_sources, read_source};
use crate::{Store, keys};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeSet;

/// One row of `generatedPagesIn` (`GeneratedPageRow` of `src/core/engine-sql/search-reads.ts`).
/// `compiled_truth` is `null` for a segmented page, as the SQL column is.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GeneratedPageRow {
    pub id: u64,
    pub frontmatter: Map<String, Value>,
    pub compiled_truth: Option<String>,
}

/// A (source, slug) ref of `livePageIdsAt`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct LivePageRef {
    pub slug: String,
    pub source_id: String,
}

/// `readPageTwinCandidates(slug, opts)`: the pages at `slug`, the sources they may live in and the page policy.
/// `source_ids` is `sourceIds` (`None` reads every source; an empty list reads none, as `ANY('{}')`);
/// `exclude_private` is `excludePrivate` as the TypeScript member read it from `privatePagesFilterForCaller('p')`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PageTwinQuery {
    pub slug: String,
    pub source_ids: Option<Vec<String>>,
    pub exclude_private: Option<PrivacyPolicy>,
}

/// One row of `readPageTwinCandidates` and `readPageTwinMeta` (`PageTwinRow` of
/// `src/core/engine-sql/search-reads.ts`): the page's origin columns and its source's freshness; the
/// timestamps are ISO text. The source columns are `null` for a page whose source record is gone (only
/// `readPageTwinMeta` reads such a page).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PageTwinRow {
    pub id: u64,
    pub source_id: String,
    pub updated_at: String,
    pub source_path: Option<String>,
    pub source_uri: Option<String>,
    pub local_path: Option<String>,
    pub last_sync_at: Option<String>,
    pub last_commit: Option<String>,
}

impl PageTwinRow {
    fn new(page: &PageRecord, source: Option<&SourceRecord>) -> Self {
        Self {
            id: page.id,
            source_id: page.source_id.clone(),
            updated_at: iso(page.updated_at_us),
            source_path: page.source_path.clone(),
            source_uri: page.source_uri.clone(),
            local_path: source.and_then(|s| s.local_path.clone()),
            last_sync_at: source.and_then(|s| s.last_sync_at_us.map(iso)),
            last_commit: source.and_then(|s| s.last_commit.clone()),
        }
    }
}

/// The fields of a page record `slugsEndingIn` needs; the rest of the record is not decoded.
#[derive(Deserialize)]
struct PageSlugLiveness {
    id: u64,
    slug: String,
    #[serde(default)]
    deleted_at_us: Option<i64>,
}

/// How many slugs `slugsEndingIn` returns at most (the SQL `LIMIT 2`).
const SLUGS_ENDING_IN_LIMIT: usize = 2;

/// SQL `frontmatter->>'dream_generated' = 'true'`: a JSON `true` or the text `"true"` at the top level.
fn says_dream_generated(frontmatter: &Map<String, Value>) -> bool {
    match frontmatter.get("dream_generated") {
        Some(Value::Bool(true)) => true,
        Some(Value::String(s)) => s == "true",
        _ => false,
    }
}

/// The ids as the SQL `::int[]` cast reads them: an id outside the int4 range is an error there.
fn int4_ids(ids: &[i64]) -> Result<BTreeSet<u64>> {
    let mut out = BTreeSet::new();
    for &id in ids {
        if i32::try_from(id).is_err() {
            return Err(StoreError::invalid(format!(
                "generatedPagesIn id {id} is out of range for type integer"
            )));
        }
        // Page ids start at 1, so a zero or negative id names no page.
        if id > 0 {
            out.insert(id as u64);
        }
    }
    Ok(out)
}

impl Store {
    /// `slugsEndingIn(sourceId, word)`: up to two live slugs of `source_id` that equal `word` or end
    /// in `/word`. The match is exact and case-sensitive (the SQL escapes LIKE's `%`, `_` and `\`).
    /// The SQL has no ORDER BY; the store returns the oldest pages first (page id order).
    pub fn slugs_ending_in(&self, source_id: &str, word: &str) -> Result<Vec<String>> {
        if source_id.contains('\0') {
            return Ok(Vec::new());
        }
        let read = self.read()?;
        let prefix = keys::text(keys::PAGE, &[source_id, ""]);
        let suffix = format!("/{word}");
        let mut found: Vec<(u64, String)> = Vec::new();
        let mut failure = None;
        scan_prefix(&*read, &prefix, false, &mut |key, v| {
            let slug = &key[prefix.len()..];
            if slug != word.as_bytes() && !slug.ends_with(suffix.as_bytes()) {
                return true;
            }
            match serde_json::from_slice::<PageSlugLiveness>(v) {
                Ok(page) => {
                    if page.deleted_at_us.is_none() {
                        found.push((page.id, page.slug));
                    }
                    true
                }
                Err(e) => {
                    failure = Some(StoreError::from(e));
                    false
                }
            }
        })?;
        if let Some(e) = failure {
            return Err(e);
        }
        found.sort();
        let mut slugs = Vec::new();
        for (id, slug) in found {
            if !page_marked(&*read, id)? {
                slugs.push(slug);
                if slugs.len() == SLUGS_ENDING_IN_LIMIT {
                    break;
                }
            }
        }
        Ok(slugs)
    }

    /// `generatedPagesIn(ids)`: the pages among `ids` that gbrain generated (frontmatter
    /// `dream_generated` true or type `extract_receipt`), deleted or not, each once, by id.
    pub fn generated_pages_in(&self, ids: &[i64]) -> Result<Vec<GeneratedPageRow>> {
        let ids = int4_ids(ids)?;
        let read = self.read()?;
        let mut out = Vec::new();
        for id in ids {
            let Some(page) = read_page_by_id(&*read, id)? else {
                continue;
            };
            if (says_dream_generated(&page.frontmatter) || page.page_type == "extract_receipt")
                && !page_marked(&*read, page.id)?
            {
                out.push(GeneratedPageRow {
                    id: page.id,
                    compiled_truth: page.compiled_truth.as_deref().map(String::from),
                    frontmatter: page.frontmatter.into_inner(),
                });
            }
        }
        Ok(out)
    }

    /// `livePageIdsAt(refs)`: the id of each live page at a `{ source_id, slug }` ref, each once
    /// however often its ref repeats, by id.
    pub fn live_page_ids_at(&self, refs: &[LivePageRef]) -> Result<Vec<u64>> {
        let read = self.read()?;
        let mut ids = BTreeSet::new();
        for r in refs {
            if let Some(page) = read_page(&*read, &r.source_id, &r.slug)?
                && page.deleted_at_us.is_none()
                && !page_marked(&*read, page.id)?
            {
                ids.insert(page.id);
            }
        }
        Ok(ids.into_iter().collect())
    }

    /// `readPageTwinCandidates(slug, opts)`: the live (not soft-deleted) page at `slug` in each source that
    /// exists and is not archived, narrowed to `source_ids` when given and, under `exclude_private`, to the
    /// pages the page policy shows, as `{ id, source_id, updated_at, source_path, source_uri, local_path,
    /// last_sync_at, last_commit }`. The SQL has no `ORDER BY` and no quarantine filter; the store answers
    /// by source id.
    pub fn read_page_twin_candidates(&self, query: &PageTwinQuery) -> Result<Vec<PageTwinRow>> {
        if query.slug.contains('\0') {
            return Ok(Vec::new());
        }
        let read = self.read()?;
        let mut owner_only = OwnerOnlyCache::default();
        let mut out = Vec::new();
        for source in all_sources(&*read)? {
            if source.archived
                || query
                    .source_ids
                    .as_ref()
                    .is_some_and(|ids| !ids.contains(&source.id))
            {
                continue;
            }
            let Some(page) = read_page(&*read, &source.id, &query.slug)? else {
                continue;
            };
            if page.deleted_at_us.is_some() {
                continue;
            }
            if let Some(policy) = &query.exclude_private
                && owner_only.page_hidden(&*read, &page, policy)?
            {
                continue;
            }
            out.push(PageTwinRow::new(&page, Some(&source)));
        }
        Ok(out)
    }

    /// `readPageTwinMeta(ids)`: the origin columns and source freshness of each page among `ids`, soft-deleted
    /// pages included, each once, by id. A page whose source record is gone answers with `null` source columns
    /// (the SQL's `LEFT JOIN`); an id that names no page has no row.
    pub fn read_page_twin_meta(&self, ids: &[i64]) -> Result<Vec<PageTwinRow>> {
        let read = self.read()?;
        let ids: BTreeSet<u64> = ids
            .iter()
            .filter_map(|id| u64::try_from(*id).ok())
            .collect();
        let mut out = Vec::new();
        for id in ids {
            let Some(page) = read_page_by_id(&*read, id)? else {
                continue;
            };
            let source = read_source(&*read, &page.source_id)?;
            out.push(PageTwinRow::new(&page, source.as_ref()));
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::{int4_ids, says_dream_generated};
    use serde_json::{Map, Value, json};

    fn fm(v: Value) -> Map<String, Value> {
        v.as_object().cloned().unwrap()
    }

    #[test]
    fn dream_generated_is_a_json_true_or_the_text_true_at_the_top_level() {
        assert!(says_dream_generated(&fm(
            json!({ "dream_generated": true })
        )));
        assert!(says_dream_generated(&fm(
            json!({ "dream_generated": "true" })
        )));
        assert!(!says_dream_generated(&fm(
            json!({ "dream_generated": false })
        )));
        assert!(!says_dream_generated(&fm(
            json!({ "dream_generated": "TRUE" })
        )));
        assert!(!says_dream_generated(&fm(json!({ "dream_generated": 1 }))));
        assert!(!says_dream_generated(&fm(
            json!({ "nested": { "dream_generated": true } })
        )));
        assert!(!says_dream_generated(&fm(json!({}))));
    }

    #[test]
    fn ids_outside_int4_are_an_error_and_non_positive_ids_name_no_page() {
        assert_eq!(
            int4_ids(&[3, 1, 3, 0, -5])
                .unwrap()
                .into_iter()
                .collect::<Vec<_>>(),
            vec![1, 3]
        );
        assert!(int4_ids(&[i64::from(i32::MAX)]).is_ok());
        assert!(int4_ids(&[i64::from(i32::MAX) + 1]).is_err());
        assert!(int4_ids(&[i64::from(i32::MIN) - 1]).is_err());
    }
}
