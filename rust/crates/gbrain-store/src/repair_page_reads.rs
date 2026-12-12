//! The live-page reads of `gbrain repair` extractor-facts and fences
//! (`src/core/engine-sql/part7b-74-d.ts`).
//!
//! Members: listLivePageIdsBySlugs, listLiveSlugSources.
//!
//! A live page is one with no `deleted_at`. Each member looks the named pages up by key, so a source or slug
//! the store does not hold costs one miss. Text holding a NUL byte is refused, as Postgres refuses it. They add no keys.

use crate::Store;
use crate::error::{INVALID_ARGUMENT, Result, StoreError};
use crate::pages::read_page;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;

/// `listLivePageIdsBySlugs({ sourceIds, slugs })`: the source and the slug match independently.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LivePagesQuery {
    pub source_ids: Vec<String>,
    pub slugs: Vec<String>,
}

/// `listLiveSlugSources({ slug, sourceIds })`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LiveSlugSourcesQuery {
    pub slug: String,
    pub source_ids: Vec<String>,
}

/// Postgres refuses text that holds a NUL byte (`22021`).
fn no_nul(op: &str, parts: &[(&str, &str)]) -> Result<()> {
    for (name, text) in parts {
        if text.contains('\0') {
            return Err(StoreError::new(
                INVALID_ARGUMENT,
                format!("{op}: {name} must not contain a NUL byte"),
            ));
        }
    }
    Ok(())
}

impl Store {
    /// `listLivePageIdsBySlugs(q)`: `{ id, source_id, slug }` of each live page whose source is one of
    /// `sourceIds` and whose slug is one of `slugs`, in source then slug byte order.
    pub fn list_live_page_ids_by_slugs(&self, q: &LivePagesQuery) -> Result<Vec<Value>> {
        const OP: &str = "listLivePageIdsBySlugs";
        for text in q.source_ids.iter().chain(&q.slugs) {
            no_nul(OP, &[("argument", text)])?;
        }
        let sources: BTreeSet<&str> = q.source_ids.iter().map(String::as_str).collect();
        let slugs: BTreeSet<&str> = q.slugs.iter().map(String::as_str).collect();
        let read = self.read()?;
        let mut rows = Vec::new();
        for source in &sources {
            for slug in &slugs {
                if let Some(page) =
                    read_page(&*read, source, slug)?.filter(|p| p.deleted_at_us.is_none())
                {
                    rows.push(
                        json!({ "id": page.id, "source_id": page.source_id, "slug": page.slug }),
                    );
                }
            }
        }
        Ok(rows)
    }

    /// `listLiveSlugSources(q)`: the sources among `sourceIds` that hold `slug` as a live page, in byte order.
    pub fn list_live_slug_sources(&self, q: &LiveSlugSourcesQuery) -> Result<Vec<String>> {
        const OP: &str = "listLiveSlugSources";
        for text in q.source_ids.iter().chain([&q.slug]) {
            no_nul(OP, &[("argument", text)])?;
        }
        let sources: BTreeSet<&str> = q.source_ids.iter().map(String::as_str).collect();
        let read = self.read()?;
        let mut found = Vec::new();
        for source in sources {
            if read_page(&*read, source, &q.slug)?.is_some_and(|p| p.deleted_at_us.is_none()) {
                found.push(source.to_string());
            }
        }
        Ok(found)
    }
}
