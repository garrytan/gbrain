//! The request, effect, fence and refresh reads of `gbrain sync status` and `gbrain doctor`
//! (src/core/engine-sql/sync-status-reads.ts): one `#[napi] impl Brain` block over
//! `gbrain_store::persistence` (rust/docs/store/journal.md, "TypeScript journal members").

use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;

use crate::store_binding::Brain;

#[napi]
impl Brain {
    /// `readSyncStatusCommittedRow(sourceId)`: `{ n, git_push_held, fence_held, last_committed_at }`.
    #[napi]
    pub fn sync_status_committed_row<'env>(
        &self,
        env: &'env Env,
        source_id: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.sync_status_committed_row(&source_id))
    }

    /// `readSyncHeadRequestRow(sourceId)`: the head request row of the source's worktree, or null.
    #[napi]
    pub fn sync_head_request_row<'env>(
        &self,
        env: &'env Env,
        source_id: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.sync_head_request_row(&source_id))
    }

    /// `readSyncRecoveryProbeRow(sourceId)`: `{ n, request_id, slug, blocked }`.
    #[napi]
    pub fn sync_recovery_probe_row<'env>(
        &self,
        env: &'env Env,
        source_id: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.sync_recovery_probe_row(&source_id))
    }

    /// The receipt of a managed-sync cursor's pending request, or null.
    #[napi]
    pub fn sync_cursor_receipt<'env>(
        &self,
        env: &'env Env,
        source_id: String,
        incarnation: String,
        request_id: String,
        principal_kind: String,
        principal_id: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.sync_cursor_receipt(
                &source_id,
                &incarnation,
                &request_id,
                &principal_kind,
                &principal_id,
            )
        })
    }

    /// The failed writeback and open refresh columns of the sync status source row.
    #[napi]
    pub fn sync_status_source_extras<'env>(
        &self,
        env: &'env Env,
        source_id: String,
        writeback: Vec<String>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.sync_status_source_extras(&source_id, &writeback)
        })
    }
}
