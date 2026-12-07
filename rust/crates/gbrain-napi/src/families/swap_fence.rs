//! The engine swap's write fence on the store (`gbrain_store::swap_fence`, rust/docs/store/swap-fence.md):
//! one `#[napi] impl Brain` block. The TypeScript side is `RustStore.swapFence` in
//! `src/core/rust-engine/store.ts`, called by the shadow child for the swap run.

use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;

use crate::store_binding::Brain;
use gbrain_store::error::{INVALID_ARGUMENT, StoreError};

#[napi]
impl Brain {
    /// `swapFence(op, runId)`: `op` is `install`, `accept`, `release` or `read` (`runId` is ignored for `read`).
    /// Resolves the marker `{ run_id, state: 'fenced' | 'accepted' }`, or null for `read` when no swap
    /// run ever fenced the store, and for `release` (which deletes the run's `fenced` marker).
    #[napi]
    pub fn swap_fence<'env>(
        &self,
        env: &'env Env,
        op: String,
        run_id: Option<String>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |store| {
            let run = || {
                run_id
                    .clone()
                    .ok_or_else(|| StoreError::new(INVALID_ARGUMENT, "swapFence needs a run id"))
            };
            match op.as_str() {
                "read" => store.swap_fence(),
                "install" => store.install_swap_fence(&run()?).map(Some),
                "accept" => store.accept_swap_fence(&run()?).map(Some),
                "release" => store.release_swap_fence(&run()?).map(|()| None),
                other => Err(StoreError::new(
                    INVALID_ARGUMENT,
                    format!("swapFence op is install, accept, release or read, not {other:?}"),
                )),
            }
        })
    }
}
