//! The recorded-origin census reads: one `#[napi] impl Brain` block over `gbrain_store::file_claims`
//! (src/core/rust-engine/store-members/file-claims.ts).
//!
//! Each method runs one store call on the pool through `Brain::run` and resolves plain JSON.

use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;
use serde_json::Value;

use crate::store_binding::{Brain, required};

#[napi]
impl Brain {
    /// `readSourceMaxPageId(sourceId)`: the source's highest page id, soft-deleted pages included, or 0.
    #[napi]
    pub fn read_source_max_page_id<'env>(
        &self,
        env: &'env Env,
        source_id: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.read_source_max_page_id(&source_id))
    }

    /// `listFileClaimCandidates({ sourceId, pageId, afterId, maxId, fileName, uriNames, win32 })`:
    /// `[{ id, slug, source_path, source_uri }]`, at most 100, in id order.
    #[napi]
    pub fn list_file_claim_candidates<'env>(
        &self,
        env: &'env Env,
        read: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.list_file_claim_candidates(&required(read, "listFileClaimCandidates read")?)
        })
    }
}
