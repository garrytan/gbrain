//! The facts write-path, repair and fence-cycle reads and the fence adoption write: `listLivePageTitles`,
//! `listPageAliasNames`, `listCaptureDuplicateCandidates`, `computeFactFingerprints`, `listOversizedStaleFacts`,
//! `listLivePersonTitles`, `listLiveEntityPages`, `listFenceRowClaims`, `adoptFactIntoFence`, `readSourceCheckoutPath`, `listPageStates`,
//! `countSegmentedVersionsOfPage` and `lockAgentWritebackSetting`, and the cross-entity duplicate read
//! `listCrossEntityExactCandidates` (its semantic mode too) and the saved row's embedding read
//! `readFactEmbeddingForDuplicate` (`gbrain_store::facts::cross_entity`).
//!
//! One `#[napi] impl Brain` block; each method runs one `gbrain_store::facts::write_path` call on the pool through
//! `Brain::run` and resolves plain JSON. The TypeScript members are src/core/rust-engine/store-members/facts-write-path.ts.

use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;
use serde_json::Value;

use crate::store_binding::{Brain, required};
use gbrain_store::facts::cross_entity::CrossEntityExactArgs;
use gbrain_store::facts::write_path::{
    AdoptFactArgs, CaptureDuplicateArgs, EntityPagesArgs, OversizedStaleArgs, PageSlugArgs,
    SourceSlugsArgs,
};

#[napi]
impl Brain {
    /// `listLivePageTitles(args)`: resolves `[{ slug, title }]`.
    #[napi]
    pub fn list_live_page_titles<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: SourceSlugsArgs = required(args, "listLivePageTitles args")?;
            s.list_live_page_titles(&a)
        })
    }

    /// `listPageAliasNames(args)`: resolves `[{ slug, alias_norm }]`.
    #[napi]
    pub fn list_page_alias_names<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: SourceSlugsArgs = required(args, "listPageAliasNames args")?;
            s.list_page_alias_names(&a)
        })
    }

    /// `listCaptureDuplicateCandidates(args)`: resolves the candidate rows, newest first.
    #[napi]
    pub fn list_capture_duplicate_candidates<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: CaptureDuplicateArgs = required(args, "listCaptureDuplicateCandidates args")?;
            s.list_capture_duplicate_candidates(&a)
        })
    }

    /// `listCrossEntityExactCandidates(args)`: resolves the exact cross-entity duplicate candidates, newest id first.
    #[napi]
    pub fn list_cross_entity_exact_candidates<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: CrossEntityExactArgs = required(args, "listCrossEntityExactCandidates args")?;
            s.list_cross_entity_exact_candidates(&a)
        })
    }

    /// `readFactEmbeddingForDuplicate(sourceId, savedId)`: resolves `{ embedding, embedding_model }` of the active saved
    /// row, or null.
    #[napi]
    pub fn read_fact_embedding_for_duplicate<'env>(
        &self,
        env: &'env Env,
        source_id: String,
        saved_id: f64,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.read_fact_embedding_for_duplicate(&source_id, saved_id)
        })
    }

    /// `listOversizedStaleFacts(args)`: resolves `[{ id, source_id, slug, fact }]`, by id.
    #[napi]
    pub fn list_oversized_stale_facts<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: OversizedStaleArgs = required(args, "listOversizedStaleFacts args")?;
            s.list_oversized_stale_facts(&a)
        })
    }

    /// `listLivePersonTitles(args)`: resolves `[{ slug, title }]`.
    #[napi]
    pub fn list_live_person_titles<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: SourceSlugsArgs = required(args, "listLivePersonTitles args")?;
            s.list_live_person_titles(&a)
        })
    }

    /// `listLiveEntityPages(args)`: resolves `[{ slug, title, type, world_readable }]`.
    #[napi]
    pub fn list_live_entity_pages<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: EntityPagesArgs = required(args, "listLiveEntityPages args")?;
            s.list_live_entity_pages(&a)
        })
    }

    /// `listFenceRowClaims(args)`: resolves `[{ row_num, fact, source }]`.
    #[napi]
    pub fn list_fence_row_claims<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: PageSlugArgs = required(args, "listFenceRowClaims args")?;
            s.list_fence_row_claims(&a)
        })
    }

    /// `adoptFactIntoFence(args)`: resolves null.
    #[napi]
    pub fn adopt_fact_into_fence<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: AdoptFactArgs = required(args, "adoptFactIntoFence args")?;
            s.adopt_fact_into_fence(&a)
        })
    }

    /// `listPageStates(args)`: resolves the page row, then its newest versions.
    #[napi]
    pub fn list_page_states<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: PageSlugArgs = required(args, "listPageStates args")?;
            s.list_page_states(&a)
        })
    }

    /// `countSegmentedVersionsOfPage(args)`: resolves the count.
    #[napi]
    pub fn count_segmented_versions_of_page<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: PageSlugArgs = required(args, "countSegmentedVersionsOfPage args")?;
            s.count_segmented_versions_of_page(&a)
        })
    }

    /// `computeFactFingerprints(texts)`: resolves the fingerprints, in order.
    #[napi]
    pub fn compute_fact_fingerprints<'env>(
        &self,
        env: &'env Env,
        texts: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.compute_fact_fingerprints(&required::<Vec<String>>(
                texts,
                "computeFactFingerprints texts",
            )?)
        })
    }

    /// `readSourceCheckoutPath(sourceId)`: resolves the checkout path or null.
    #[napi]
    pub fn read_source_checkout_path<'env>(
        &self,
        env: &'env Env,
        source_id: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.read_source_checkout_path(&source_id))
    }

    /// `lockAgentWritebackSetting(key)`: resolves once the setting's changes are serialized. The store's single
    /// write transaction is that serialization, so the member only validates the key (the store note names the
    /// guarantee the TypeScript `lockSourceShared` adapter documents).
    #[napi]
    pub fn lock_agent_writeback_setting<'env>(
        &self,
        env: &'env Env,
        key: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let key: String = required(key, "lockAgentWritebackSetting key")?;
            s.lock_agent_writeback_setting(&key)
        })
    }
}
