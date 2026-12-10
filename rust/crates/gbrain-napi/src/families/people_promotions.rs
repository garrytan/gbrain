//! Native receipt storage. Cleanup integration remains explicitly deferred.
use crate::store_binding::Brain;
use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;
#[napi]
impl Brain {
    #[napi]
    pub fn read_people_promotion_receipt<'env>(
        &self,
        env: &'env Env,
        input: serde_json::Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.read_people_promotion_receipt(&input))
    }
    #[napi]
    pub fn list_pending_people_promotions<'env>(
        &self,
        env: &'env Env,
        input: serde_json::Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.list_pending_people_promotions(&input))
    }
    #[napi]
    pub fn insert_people_promotion_receipt<'env>(
        &self,
        env: &'env Env,
        input: serde_json::Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.insert_people_promotion_receipt(&input))
    }
    #[napi]
    pub fn patch_people_promotion_receipt<'env>(
        &self,
        env: &'env Env,
        input: serde_json::Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.patch_people_promotion_receipt(&input))
    }
    #[napi]
    pub fn acquire_people_promotion_lease<'env>(
        &self,
        env: &'env Env,
        input: serde_json::Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.acquire_people_promotion_lease(&input))
    }
    #[napi]
    pub fn release_people_promotion_lease<'env>(
        &self,
        env: &'env Env,
        input: serde_json::Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.release_people_promotion_lease(&input))
    }
}
