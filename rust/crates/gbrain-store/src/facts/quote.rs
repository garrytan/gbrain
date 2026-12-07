//! The quote reads of a fact surface (src/core/engine-sql/facts-trust.ts): `listFactsFromQuotedPages`,
//! `listFactQuotedPageMatches` and `listOwnerTierFacts`. search/transcript-quote.ts fences the facts these name before a model
//! reads them.
//!
//! A fact is from a quoted page through the page that holds it (`source_markdown_slug`), the page a
//! backstop fact's `source_session` names, or one of its recorded input pages (`derivation_inputs.rs`).
//! Each page may be soft-deleted: the SQL reads every `pages` row.

use super::{FactRecord, read_fact};
use crate::Store;
use crate::error::{Result, StoreError};
use crate::kv::KvRead;
use crate::pages::{PageRecord, read_page, read_page_by_id, versions_of};
use crate::trust::TrustTier;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct QuotedPagesQuery {
    pub ids: Vec<u64>,
    pub page_types: Vec<String>,
    /// `[source, session prefix]` pairs: a fact saved by `source` whose `source_session` starts
    /// with the prefix names the page slug after it.
    pub backstop: Vec<(String, String)>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct OwnerTierQuery {
    pub ids: Vec<u64>,
    pub floor: String,
}

/// The fact rows of `ids` that exist, in ascending id order, each once.
fn fact_rows(read: &dyn KvRead, ids: &[u64]) -> Result<Vec<FactRecord>> {
    let mut out = Vec::new();
    for id in ids.iter().copied().collect::<BTreeSet<u64>>() {
        if let Some(row) = read_fact(read, id)? {
            out.push(row);
        }
    }
    Ok(out)
}

/// A page row of `source_id` at `slug` (deleted too) whose type is one of `types`.
fn page_of_type(read: &dyn KvRead, source_id: &str, slug: &str, types: &[String]) -> Result<bool> {
    Ok(read_page(read, source_id, slug)?.is_some_and(|p| types.contains(&p.page_type)))
}

/// Whether one of fact `id`'s recorded input pages has a type in `types` (an input id that is not a page id matches
/// nothing, as the SQL's `CASE WHEN input_id ~ '^[0-9]{1,18}$'` gives NULL).
fn derived_from_quoted_page(read: &dyn KvRead, id: u64, types: &[String]) -> Result<bool> {
    for (table, input_id) in crate::generations::inputs_of(read, "facts", &id.to_string())? {
        if table != "pages"
            || input_id.is_empty()
            || input_id.len() > 18
            || !input_id.bytes().all(|b| b.is_ascii_digit())
        {
            continue;
        }
        if let Ok(page_id) = input_id.parse::<u64>()
            && read_page_by_id(read, page_id)?.is_some_and(|p| types.contains(&p.page_type))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The slug a backstop fact's `source_session` names: the first `[source, prefix]` pair of `backstop` whose source is the
/// fact's and whose prefix starts the session, as the SQL's `CASE WHEN source = .. AND left(session, ..) = prefix ..` reads.
fn backstop_slug<'a>(row: &'a FactRecord, backstop: &[(String, String)]) -> Option<&'a str> {
    let session = row.source_session.as_deref()?;
    backstop
        .iter()
        .filter(|(source, _)| *source == row.source)
        .find_map(|(_, prefix)| session.strip_prefix(prefix.as_str()))
}

/// Whether `page` changed after the fact was saved: updated after it, or holding a version taken after it. Every
/// timestamp is stored (`NOT NULL` in the SQL), so the SQL's `COALESCE(.. > .., true)` for a missing one never applies.
fn page_changed_since(read: &dyn KvRead, page: &PageRecord, fact_created_us: i64) -> Result<bool> {
    Ok(page.updated_at_us > fact_created_us
        || versions_of(read, page.id)?
            .iter()
            .any(|v| v.snapshot_at_us > fact_created_us))
}

impl Store {
    /// `listFactsFromQuotedPages`: the ids of `ids` whose holding page, or the page a backstop
    /// session names, has a type in `pageTypes`; ascending.
    pub fn list_facts_from_quoted_pages(&self, q: &QuotedPagesQuery) -> Result<Vec<u64>> {
        let read = self.read()?;
        let mut out = Vec::new();
        for row in fact_rows(&*read, &q.ids)? {
            let held = match row.source_markdown_slug.as_deref() {
                Some(slug) => page_of_type(&*read, &row.source_id, slug, &q.page_types)?,
                None => false,
            };
            let named = match backstop_slug(&row, &q.backstop) {
                Some(slug) if !held => page_of_type(&*read, &row.source_id, slug, &q.page_types)?,
                _ => false,
            };
            // A recorded input page of the fact (`derivation_inputs`, `input_table = 'pages'`) of a quoted type; any
            // source, deleted too, as the SQL joins `pages` by id alone.
            let derived =
                !held && !named && derived_from_quoted_page(&*read, row.id, &q.page_types)?;
            if held || named || derived {
                out.push(row.id);
            }
        }
        Ok(out)
    }

    /// `listFactQuotedPageMatches`: for each of `ids` (ascending), every page of a type in `pageTypes` it was taken from
    /// (the page that holds it, a recorded input page, the page a backstop session names; deleted pages too), once per
    /// page and ascending by page id, as `{id, page_id, source_id, slug, type, changed}`.
    pub fn list_fact_quoted_page_matches(&self, q: &QuotedPagesQuery) -> Result<Vec<Value>> {
        let read = self.read()?;
        let mut out = Vec::new();
        for row in fact_rows(&*read, &q.ids)? {
            let mut pages: BTreeMap<u64, PageRecord> = BTreeMap::new();
            let mut take = |page: Option<PageRecord>| {
                if let Some(p) = page.filter(|p| q.page_types.contains(&p.page_type)) {
                    pages.insert(p.id, p);
                }
            };
            if let Some(slug) = row.source_markdown_slug.as_deref() {
                take(read_page(&*read, &row.source_id, slug)?);
            }
            for (table, input_id) in
                crate::generations::inputs_of(&*read, "facts", &row.id.to_string())?
            {
                if table == "pages"
                    && !input_id.is_empty()
                    && input_id.len() <= 18
                    && input_id.bytes().all(|b| b.is_ascii_digit())
                    && let Ok(page_id) = input_id.parse::<u64>()
                {
                    take(read_page_by_id(&*read, page_id)?);
                }
            }
            if let Some(slug) = backstop_slug(&row, &q.backstop) {
                take(read_page(&*read, &row.source_id, slug)?);
            }
            for page in pages.values() {
                out.push(json!({
                    "id": row.id,
                    "page_id": page.id,
                    "source_id": page.source_id,
                    "slug": page.slug,
                    "type": page.page_type,
                    "changed": page_changed_since(&*read, page, row.created_at_us)?,
                }));
            }
        }
        Ok(out)
    }

    /// `listOwnerTierFacts`: the ids of `ids` whose stored tier ranks at or above `floor`;
    /// ascending. A floor that names no tier matches nothing (the SQL compares with NULL).
    pub fn list_owner_tier_facts(&self, q: &OwnerTierQuery) -> Result<Vec<u64>> {
        if q.ids.is_empty() {
            return Ok(Vec::new());
        }
        let floor = TrustTier::parse(&q.floor).ok_or_else(|| {
            StoreError::invalid(format!(
                "listOwnerTierFacts: unknown trust tier {:?}",
                q.floor
            ))
        })?;
        let read = self.read()?;
        Ok(fact_rows(&*read, &q.ids)?
            .into_iter()
            .filter(|row| row.tier().rank() >= floor.rank())
            .map(|row| row.id)
            .collect())
    }
}
