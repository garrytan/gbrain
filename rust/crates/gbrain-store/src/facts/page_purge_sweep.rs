//! The deletes of a page purge's sweep that live with the facts: `deletePurgedPageFacts` (SQL in
//! src/core/engine-sql/page-purge-sweep.ts), every fact of the page (`PAGE_FACTS`: filed on it, or extracted from it and
//! filed on none) removed with its index entries; and `deletePurgedSlugStoreRows` (engine-sql/purge-slug-stores.ts), the
//! scrub of the stores keyed to a purged slug outside any foreign key. The fact tombstones a purge writes are
//! `purge_ledger.rs`'s.
//!
//! The store keeps no `core_edit_notices` (they answer 0); every other store of the scrub is kept and scrubbed here, the
//! secret store included: the purge runs `secret_store::purge` in the same write, so the occurrences of the purged slugs
//! and of the purged pages (read by id before the page row goes) and every sealed original nothing else references leave
//! with them. `secretStore` stays false, so the caller does not run its own SQL scrub on top.

use super::page_purge_reads::page_facts;
use super::read_fact;
use crate::Store;
use crate::error::{Result, StoreError};
use crate::facts::delete_fact;
use crate::links::no_nul;
use crate::trust::WriteTrust;
use serde_json::{Value, json};
use std::collections::BTreeSet;

impl Store {
    /// `deletePurgedPageFacts(sourceId, slug)`: deletes the facts of the page, all of them (withdrawn and outcome markers
    /// included); how many. A fact another one names as its successor lets that one keep its row with `superseded_by` cleared
    /// (`ON DELETE SET NULL`), as `delete_fact` does; each row is read again before it goes, because that clearing rewrites
    /// the rows of the page it reaches.
    pub fn delete_purged_page_facts(&self, source_id: &str, slug: &str) -> Result<u64> {
        no_nul(
            "deletePurgedPageFacts",
            &[("sourceId", source_id), ("slug", slug)],
        )?;
        let trust = WriteTrust::default();
        self.write(|tx| {
            let doomed = page_facts(&*tx, source_id, slug)?;
            for fact in &doomed {
                if let Some(current) = read_fact(&*tx, fact.id)? {
                    delete_fact(tx, &trust, &current)?;
                }
            }
            Ok(doomed.len() as u64)
        })
    }

    /// `deletePurgedSlugStoreRows(sourceId, slugs)`: deletes the rows of `slugs` in the source from the stores keyed to a page by
    /// source and slug: take proposals, open loops, (core edit notices: none kept), page aliases, the slug aliases that resolve to
    /// a slug, the rename rows that end at one, and the secret store (the occurrences of the slugs and of their pages, and the
    /// sealed originals only they held, counted as `secret_store_occurrence` and `secret_store` when any went).
    /// `{ removed, secretStore: false }`; `removed` is empty for no slugs.
    pub fn delete_purged_slug_store_rows(
        &self,
        source_id: &str,
        slugs: &[String],
    ) -> Result<Value> {
        self.delete_purged_slug_store_rows_naming(source_id, slugs, &[])
    }

    /// [`Store::delete_purged_slug_store_rows`] that also removes the occurrences `named` (ids as text, as
    /// `listPageSecretOccurrences` answers them): a caller that read them before it deleted the page passes them, because the
    /// delete clears the page id that finds an occurrence recorded under a slug the page had before a rename.
    pub fn delete_purged_slug_store_rows_naming(
        &self,
        source_id: &str,
        slugs: &[String],
        named: &[String],
    ) -> Result<Value> {
        let op = "deletePurgedSlugStoreRows";
        no_nul(op, &[("sourceId", source_id)])?;
        for slug in slugs {
            no_nul(op, &[("slugs", slug)])?;
        }
        let mut named_ids = BTreeSet::new();
        for id in named {
            named_ids.insert(id.parse::<u64>().map_err(|_| {
                StoreError::invalid(format!("{op}: secretOccurrences names {id:?}, not an occurrence id"))
            })?);
        }
        if slugs.is_empty() {
            return Ok(json!({ "removed": {}, "secretStore": false }));
        }
        let wanted: BTreeSet<&str> = slugs.iter().map(String::as_str).collect();
        self.write(|tx| {
            let take_proposals = crate::takes::proposals::remove_for_slugs(tx, source_id, &wanted)?;
            let open_loops = crate::facts::loops::remove_for_slugs(tx, source_id, &wanted)?;
            let aliases = crate::aliases::scrub_purged_slug_stores(tx, source_id, slugs)?;
            // The page rows are still here (the purge deletes them after its sweep): their occurrences are named by id,
            // because deleting a page clears the `page_id` that finds one recorded under a slug the page had before a rename.
            let mut on_pages = named_ids.clone();
            for slug in &wanted {
                if let Some(page) = crate::pages::read_page(&*tx, source_id, slug)? {
                    on_pages.extend(crate::secret_store::page_occurrence_ids(&*tx, page.id)?);
                }
            }
            let slugs: Vec<String> = wanted.iter().map(|s| (*s).to_owned()).collect();
            let (secret_occurrences, secret_entries) =
                crate::secret_store::purge(tx, source_id, &slugs, &on_pages)?;
            let mut removed = json!({
                "take_proposals": take_proposals,
                "open_loops": open_loops,
                "core_edit_notices": 0,
                "page_aliases": aliases.page_aliases,
                "slug_aliases": aliases.slug_aliases,
                "slug_rename_history": aliases.slug_rename_history,
            });
            // Named only when something went: the caller names both stores at 0 otherwise, as the SQL engines' receipt does.
            if secret_occurrences > 0 || secret_entries > 0 {
                removed["secret_store_occurrence"] = json!(secret_occurrences);
                removed["secret_store"] = json!(secret_entries);
            }
            Ok(json!({ "removed": removed, "secretStore": false }))
        })
    }

    /// `listPageSecretOccurrences(pageIds)`: `{ id, page_id }` of the page-level secret occurrences (those recorded on the page,
    /// not on a commit) of the pages, by occurrence id. `id` is text, as the SQL engines' `id::text`.
    pub fn list_page_secret_occurrences(&self, page_ids: &[i64]) -> Result<Vec<Value>> {
        let read = self.read()?;
        let mut found = BTreeSet::new();
        for page_id in page_ids {
            let Ok(page) = u64::try_from(*page_id) else {
                continue;
            };
            for id in crate::secret_store::page_occurrence_ids(&*read, page)? {
                found.insert((id, *page_id));
            }
        }
        Ok(found
            .into_iter()
            .map(|(id, page_id)| json!({ "id": id.to_string(), "page_id": page_id }))
            .collect())
    }
}
