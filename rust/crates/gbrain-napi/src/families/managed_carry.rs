//! The managed carry (`gbrain_store::persistence::carry`, rust/docs/store/persistence.md, "Managed carry"): moves the
//! `persistence_*` relations of a managed brain into the store as native records during an engine swap. One
//! `#[napi] impl Brain` block; the TypeScript side is the `RustStore` members of the same names
//! (`src/core/rust-engine/store.ts`), which the swap run reaches through the shadow child.

use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;
use serde_json::Value;

use crate::store_binding::{Brain, required};
use gbrain_store::seed::{DigestInput, SeedRow};

#[napi]
impl Brain {
    /// `managedCarryPlan()`: `{ version, relations: [{ relation, key, columns, carry: 'rows' | 'derived' }] }`. Read only.
    #[napi]
    pub fn managed_carry_plan<'env>(&self, env: &'env Env) -> napi::Result<Object<'env>> {
        self.run(env, |s| Ok(s.managed_carry_plan()))
    }

    /// `carryManagedRows(seedId, runId, relation, rows, digests)`: resolves `{ stored }`.
    #[napi]
    pub fn carry_managed_rows<'env>(
        &self,
        env: &'env Env,
        seed_id: String,
        run_id: String,
        relation: String,
        rows: Value,
        digests: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let rows: Vec<SeedRow> = required(rows, "carryManagedRows rows")?;
            let digests: Vec<DigestInput> = required(digests, "carryManagedRows digests")?;
            s.carry_managed_rows(&seed_id, &run_id, &relation, rows, &digests)
        })
    }

    /// `carryManagedDelete(seedId, runId, relation, sorts)`: `sorts` are hex sort keys. Resolves `{ deleted }`.
    #[napi]
    pub fn carry_managed_delete<'env>(
        &self,
        env: &'env Env,
        seed_id: String,
        run_id: String,
        relation: String,
        sorts: Vec<String>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.carry_managed_delete(&seed_id, &run_id, &relation, &sorts)
        })
    }

    /// `carryManagedClear(seedId, runId, relation)`: removes every carried record and digest entry of the relation.
    /// Resolves `{ cleared }`.
    #[napi]
    pub fn carry_managed_clear<'env>(
        &self,
        env: &'env Env,
        seed_id: String,
        run_id: String,
        relation: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.carry_managed_clear(&seed_id, &run_id, &relation)
        })
    }

    /// `carryManagedEntries(seedId, relation, sorts)`: resolves `[{ sort, digest | null }]` in the order asked.
    #[napi]
    pub fn carry_managed_entries<'env>(
        &self,
        env: &'env Env,
        seed_id: String,
        relation: String,
        sorts: Vec<String>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.carry_managed_entries(&seed_id, &relation, &sorts)
        })
    }

    /// `carryManagedDigest(seedId, relation)`: resolves `{ rows, digest }` over the relation's carried entries.
    #[napi]
    pub fn carry_managed_digest<'env>(
        &self,
        env: &'env Env,
        seed_id: String,
        relation: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.carry_managed_digest(&seed_id, &relation))
    }

    /// `carryManagedExport(relation, after, limit)`: resolves `{ rows, next }`, up to `limit` rows (at most 1000) of a
    /// carried `rows` relation read back as primary rows in Postgres text, after the hex key `after`. Read only.
    #[napi]
    pub fn carry_managed_export<'env>(
        &self,
        env: &'env Env,
        relation: String,
        after: Option<String>,
        limit: u32,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.carry_managed_export(&relation, after.as_deref(), limit as usize)
        })
    }

    /// `carryManagedFinish(seedId, runId, primaryNow?, primarySequenceFloor?)`: resolves
    /// `{ relations: [{ relation, rows, digest }], floors }`. `primaryNow` is the primary's clock as an ISO-8601
    /// instant; it lets finish tell a lapsed consumer from a live one. `primarySequenceFloor` is the last
    /// `persistence_requests.sequence` the primary handed out, as a decimal string: the store's counter ends past it.
    #[napi]
    pub fn carry_managed_finish<'env>(
        &self,
        env: &'env Env,
        seed_id: String,
        run_id: String,
        primary_now: Option<String>,
        primary_sequence_floor: Option<String>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.carry_managed_finish_with_floor(
                &seed_id,
                &run_id,
                primary_now.as_deref(),
                primary_sequence_floor.as_deref(),
            )
        })
    }
}
