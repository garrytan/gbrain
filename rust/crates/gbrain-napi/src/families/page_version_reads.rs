//! The two page reads of the trust page handlers: the members of `engine-sql/part7b-72.ts`
//! (`readPageVersion`, `readProposalTargetRevision`).

use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;

use super::takes::bigint;
use crate::store_binding::Brain;

#[napi]
impl Brain {
    /// `readPageVersion(versionId, pageId)`: the `page_versions` row when it belongs to the page, or `null`.
    #[napi]
    pub fn read_page_version<'env>(
        &self,
        env: &'env Env,
        version_id: i64,
        page_id: i64,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.read_page_version(version_id, page_id))
    }

    /// `readProposalTargetRevision(proposalId)`: the `knowledge_revision` of the page the proposal targets, or `null`. The id
    /// is the bigint the SQL engines bind for the number (the digits JavaScript prints), so one past 2^53 is not rounded.
    #[napi]
    pub fn read_proposal_target_revision<'env>(
        &self,
        env: &'env Env,
        proposal_id: f64,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.read_proposal_target_revision(bigint(proposal_id, "readProposalTargetRevision id")?)
        })
    }
}
