//! Track 2 purge and repair NAPI members.
//!
//! Shared registration belongs to the integration owner: add `mod part7_repair33;` to
//! `families/mod.rs` only with the matching store module and descriptor/store-member wiring.

use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;
use serde_json::Value;

use crate::store_binding::{Brain, required};
use gbrain_store::StoreError;
use gbrain_store::facts::part7_repair33::{ImpactLogInsert, TimelineRowRewriteById};

fn whole(value: f64, what: &str) -> Result<i64, StoreError> {
    if value.is_finite() && value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0 {
        Ok(value as i64)
    } else {
        Err(StoreError::invalid(format!(
            "{what} must be a whole number: {value}"
        )))
    }
}

#[napi]
impl Brain {
    /// `insertImpactLogRow(row)`: appends one durable migration impact record.
    #[napi]
    pub fn insert_impact_log_row<'env>(
        &self,
        env: &'env Env,
        row: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let row: ImpactLogInsert = required(row, "insertImpactLogRow row")?;
            s.insert_impact_log_row(&row)
        })
    }

    /// `deriveAccessReaders(pageId)`: validates the native live reader derivation and resolves
    /// changed rows. Native stores no stale reader cache, so healthy pages resolve `[]`.
    #[napi]
    pub fn derive_access_readers<'env>(
        &self,
        env: &'env Env,
        page_id: f64,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.derive_access_readers(whole(page_id, "deriveAccessReaders pageId")?)
        })
    }

    /// `rewriteTimelineRowById({ id, source, summary, detail })`: the master-compatible id-only
    /// rewrite. The caller has already scoped and locked the row before invoking this method.
    #[napi]
    pub fn rewrite_timeline_row_by_id<'env>(
        &self,
        env: &'env Env,
        row: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let row: TimelineRowRewriteById = required(row, "rewriteTimelineRowById row")?;
            s.rewrite_timeline_row_by_id(&row)
        })
    }
}
