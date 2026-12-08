//! The doctor's managed-sync, purge, atom and re-chunk checkpoint reads served from the store
//! (`gbrain-store` `persistence::doctor_checkpoint_rows`); the TypeScript members are in
//! `src/core/rust-engine/store-members/doctor-checkpoints.ts`.

use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;

use crate::store_binding::Brain;

#[napi]
impl Brain {
    /// `listPurgeParks(op)`: resolves `[{ fingerprint, park }]`.
    #[napi]
    pub fn list_purge_parks<'env>(&self, env: &'env Env, op: String) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.list_purge_parks(&op))
    }

    /// `listUnfinishedManagedSyncCursors()`: resolves the fingerprints.
    #[napi]
    pub fn list_unfinished_managed_sync_cursors<'env>(
        &self,
        env: &'env Env,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.list_unfinished_managed_sync_cursors())
    }

    /// `listManagedSyncPassStops(sourceIds)`: resolves `[{ fingerprint, updated_at, failure }]`.
    #[napi]
    pub fn list_managed_sync_pass_stops<'env>(
        &self,
        env: &'env Env,
        source_ids: Option<Vec<String>>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.list_managed_sync_pass_stops(source_ids.as_deref())
        })
    }

    /// `listManagedSyncBacklogHeaders()`: resolves the headers.
    #[napi]
    pub fn list_managed_sync_backlog_headers<'env>(
        &self,
        env: &'env Env,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.list_managed_sync_backlog_headers())
    }

    /// `readManagedSyncPassRow(op, fingerprint)`: resolves `{ value, updated_at, read_at }` or null.
    #[napi]
    pub fn read_managed_sync_pass_row<'env>(
        &self,
        env: &'env Env,
        op: String,
        fingerprint: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.read_managed_sync_pass_row(&op, &fingerprint)
        })
    }

    /// `listLiveManagedSyncPassRows(op, sourceIds)`: resolves `[{ source_id, value, updated_at, read_at }]`.
    #[napi]
    pub fn list_live_managed_sync_pass_rows<'env>(
        &self,
        env: &'env Env,
        op: String,
        source_ids: Option<Vec<String>>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.list_live_managed_sync_pass_rows(&op, source_ids.as_deref())
        })
    }

    /// `listCheckpointBlockedSources(sourceIds)`: resolves the source ids.
    #[napi]
    pub fn list_checkpoint_blocked_sources<'env>(
        &self,
        env: &'env Env,
        source_ids: Option<Vec<String>>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.list_checkpoint_blocked_sources(source_ids.as_deref())
        })
    }

    /// `listHeldManagedAtomRows(sourceIds, excludedRole)`: resolves the held rows' text columns.
    #[napi]
    pub fn list_held_managed_atom_rows<'env>(
        &self,
        env: &'env Env,
        source_ids: Option<Vec<String>>,
        excluded_role: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.list_held_managed_atom_rows(source_ids.as_deref(), &excluded_role)
        })
    }

    /// `listCredentialResealHoldRows(producer, sourceIds)`: resolves `[{ hold, segmented }]`.
    #[napi]
    pub fn list_credential_reseal_hold_rows<'env>(
        &self,
        env: &'env Env,
        producer: String,
        source_ids: Option<Vec<String>>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.list_credential_reseal_hold_rows(&producer, source_ids.as_deref())
        })
    }
}
