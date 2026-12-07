//! Retrieval feedback: the event, rating and status members of `engine-sql/retrieval-feedback.ts`
//! (rust/docs/store/retrieval-feedback.md).

use gbrain_store::retrieval_feedback::{RatingBatchInput, RetrievalEventInput};
use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;
use serde_json::Value;

use crate::store_binding::{Brain, required};

#[napi]
impl Brain {
    /// `insertRetrievalEvents(events)`: records the events, their pages and links; resolves null.
    #[napi]
    pub fn insert_retrieval_events<'env>(
        &self,
        env: &'env Env,
        events: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let events: Vec<RetrievalEventInput> =
                required(events, "insertRetrievalEvents events")?;
            s.insert_retrieval_events(&events)
        })
    }

    /// `readPageFeedbackWeights(pageIds)`: `[{ id, content_hash, weight }]`, each page row's learned weight.
    #[napi]
    pub fn read_page_feedback_weights<'env>(
        &self,
        env: &'env Env,
        page_ids: Vec<f64>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.read_page_feedback_weights(&page_ids))
    }

    /// `readRetrievalEvent(id)`: the event with its pages and links, or null.
    #[napi]
    pub fn read_retrieval_event<'env>(
        &self,
        env: &'env Env,
        id: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.read_retrieval_event(&id))
    }

    /// `applyRetrievalRatings(args)`: the batch's ratings with the weights they hold.
    #[napi]
    pub fn apply_retrieval_ratings<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let batch: RatingBatchInput = required(args, "applyRetrievalRatings args")?;
            s.apply_retrieval_ratings(&batch)
        })
    }

    /// `readFeedbackStatus()`: the counts and the lowest and highest page weights.
    #[napi]
    pub fn read_feedback_status<'env>(&self, env: &'env Env) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.read_feedback_status())
    }

    /// `scrubPurgedFeedbackRows(sourceId, slugs)`: deletes the event pages, event links, ratings and weights naming a purged
    /// slug; resolves `{ retrieval_event_pages, retrieval_event_links, retrieval_feedback, retrieval_weights }`, the rows each lost.
    #[napi]
    pub fn scrub_purged_feedback_rows<'env>(
        &self,
        env: &'env Env,
        source_id: String,
        slugs: Vec<String>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.scrub_purged_feedback_rows(&source_id, &slugs)
        })
    }
}
