//! The group d repair members of part 7b (7.4): `listLivePageIdsBySlugs`, `listLiveSlugSources`,
//! `restoreUnwithdrawnFact` and `deleteOrphanedFenceHoldRow`.
//!
//! One `#[napi] impl Brain` block; each method runs one store call on the pool through `Brain::run` and resolves plain
//! JSON. The TypeScript members are in src/core/rust-engine/store-members/part7b-74-d.ts.

use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;
use serde_json::Value;

use crate::store_binding::{Brain, required};
use gbrain_store::facts::unwithdrawn_restore_write::UnwithdrawnRestoreArgs;
use gbrain_store::generations::OrphanedHoldKey;
use gbrain_store::repair_page_reads::{LivePagesQuery, LiveSlugSourcesQuery};

#[napi]
impl Brain {
    /// `listLivePageIdsBySlugs({ sourceIds, slugs })`: resolves `{ id, source_id, slug }` rows.
    #[napi]
    pub fn list_live_page_ids_by_slugs<'env>(
        &self,
        env: &'env Env,
        query: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let q: LivePagesQuery = required(query, "listLivePageIdsBySlugs query")?;
            s.list_live_page_ids_by_slugs(&q)
        })
    }

    /// `listLiveSlugSources({ slug, sourceIds })`: resolves the source ids.
    #[napi]
    pub fn list_live_slug_sources<'env>(
        &self,
        env: &'env Env,
        query: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let q: LiveSlugSourcesQuery = required(query, "listLiveSlugSources query")?;
            s.list_live_slug_sources(&q)
        })
    }

    /// `restoreUnwithdrawnFact(args)`: resolves whether it restored the fact.
    #[napi]
    pub fn restore_unwithdrawn_fact<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: UnwithdrawnRestoreArgs = required(args, "restoreUnwithdrawnFact args")?;
            s.restore_unwithdrawn_fact(&a)
        })
    }

    /// `deleteOrphanedFenceHoldRow(key)`: resolves whether it deleted the hold row.
    #[napi]
    pub fn delete_orphaned_fence_hold_row<'env>(
        &self,
        env: &'env Env,
        key: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let k: OrphanedHoldKey = required(key, "deleteOrphanedFenceHoldRow key")?;
            s.delete_orphaned_fence_hold_row(&k)
        })
    }
}
