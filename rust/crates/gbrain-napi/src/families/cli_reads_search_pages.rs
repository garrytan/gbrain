//! The page reads of hybrid search's ranking stage (gbrain-store `cli_reads::search_reads_pages`):
//! the bare-slug suffix lookup, the generated pages among ids, the live page ids at refs and the twin reads
//! of collapse and get_page.
//!
//! One `#[napi] impl Brain` block per family file; `families/mod.rs` lists every family once.

use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;
use serde_json::Value;

use crate::store_binding::{Brain, required};

#[napi]
impl Brain {
    /// `slugsEndingIn(sourceId, word)`: up to two live slugs equal to `word` or ending in `/word`.
    #[napi]
    pub fn slugs_ending_in<'env>(
        &self,
        env: &'env Env,
        source_id: String,
        word: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.slugs_ending_in(&source_id, &word))
    }

    /// `generatedPagesIn(ids)`: `{ id, frontmatter, compiled_truth }` of the generated pages among `ids`.
    #[napi]
    pub fn generated_pages_in<'env>(
        &self,
        env: &'env Env,
        ids: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.generated_pages_in(&required::<Vec<i64>>(ids, "generatedPagesIn ids")?)
        })
    }

    /// `livePageIdsAt(refs)`: the ids of the live pages at `{ slug, source_id }` refs.
    #[napi]
    pub fn live_page_ids_at<'env>(
        &self,
        env: &'env Env,
        refs: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.live_page_ids_at(&required::<Vec<_>>(refs, "livePageIdsAt refs")?)
        })
    }

    /// `readPageTwinCandidates(slug, opts)`: the pages at one slug with their source's freshness
    /// (`PageTwinQuery`).
    #[napi]
    pub fn read_page_twin_candidates<'env>(
        &self,
        env: &'env Env,
        query: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let q: gbrain_store::cli_reads::search_reads_pages::PageTwinQuery =
                required(query, "readPageTwinCandidates query")?;
            s.read_page_twin_candidates(&q)
        })
    }

    /// `readPageTwinMeta(ids)`: the origin columns and source freshness of the pages among `ids`.
    #[napi]
    pub fn read_page_twin_meta<'env>(
        &self,
        env: &'env Env,
        ids: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.read_page_twin_meta(&required::<Vec<i64>>(ids, "readPageTwinMeta ids")?)
        })
    }
}
