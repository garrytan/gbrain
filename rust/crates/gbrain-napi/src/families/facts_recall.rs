//! The candidate-pool reads of a fact recall: `readFactsEmbeddingColumn`, `listNearestFacts`, `listSlotRows`,
//! `listEntityDatedFacts`, `listMentionedEntityDatedFacts`, `readUnslottedTransitionRows`, `listPoolUnbackedKeys`, `listCallOffCueFacts`, `listPoolEntityPairs` and
//! `listPooledFactRows`, and memory_recall's two reads,
//! `readFactWrittenDates` and `readOwnMemberFactIds` (its dates and own-page flag).
//!
//! One `#[napi] impl Brain` block; each method runs one `gbrain_store::facts::recall` call on the pool through
//! `Brain::run` and resolves plain JSON. The TypeScript members (src/core/rust-engine/store-members/facts-recall.ts)
//! resolve the caller's read policy and refuse what the store cannot answer.

use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;
use serde_json::Value;

use crate::store_binding::{Brain, required};
use gbrain_store::facts::entity_dated::{EntityDatedArgs, MentionedDatedArgs};
use gbrain_store::facts::recall::{
    CueArgs, NearestArgs, OwnMemberArgs, PairsArgs, PooledRowsArgs, SlotArgs, TransitionArgs,
    UnbackedArgs,
};

#[napi]
impl Brain {
    /// `readFactsEmbeddingColumn()`: resolves `{ type, dims }`.
    #[napi]
    pub fn read_facts_embedding_column<'env>(&self, env: &'env Env) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.read_facts_embedding_column())
    }

    /// `listFactSourcePages(ids)`: resolves `[{ id, page_id, slug, title, type }]`, the holding page of each fact.
    #[napi]
    pub fn list_fact_source_pages<'env>(
        &self,
        env: &'env Env,
        ids: Vec<f64>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.list_fact_source_pages(&ids))
    }

    /// `readFactWrittenDates(ids)`: resolves `[{ id, d }]`, the UTC day (`YYYY-MM-DD`) each named fact is valid from.
    #[napi]
    pub fn read_fact_written_dates<'env>(
        &self,
        env: &'env Env,
        ids: Vec<f64>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.read_fact_written_dates(&ids))
    }

    /// `readOwnMemberFactIds(args)`: resolves `[{ id }]`, the named private facts that sit on the caller's own member page.
    #[napi]
    pub fn read_own_member_fact_ids<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: OwnMemberArgs = required(args, "readOwnMemberFactIds args")?;
            s.read_own_member_fact_ids(&a)
        })
    }

    /// `listTypedClaimFactsAtPages(pageSlugs, entitySlugs)`: resolves the typed-claim facts held on those pages about
    /// those entities, `valid_from` as ISO text.
    #[napi]
    pub fn list_typed_claim_facts_at_pages<'env>(
        &self,
        env: &'env Env,
        page_slugs: Vec<String>,
        entity_slugs: Vec<String>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.list_typed_claim_facts_at_pages(&page_slugs, &entity_slugs)
        })
    }

    /// `listFactHoldingRefs(ids)`: resolves `[{ id, source_id, slug, entity_slug }]`, each fact's holding page ref.
    #[napi]
    pub fn list_fact_holding_refs<'env>(
        &self,
        env: &'env Env,
        ids: Vec<f64>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.list_fact_holding_refs(&ids))
    }

    /// `listNearestFacts(args)`: resolves the pool rows nearest the vector, each with its `similarity`.
    #[napi]
    pub fn list_nearest_facts<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: NearestArgs = required(args, "listNearestFacts args")?;
            s.list_nearest_facts(&a)
        })
    }

    /// `listSlotRows(args)`: resolves the active slot rows of the slots.
    #[napi]
    pub fn list_slot_rows<'env>(&self, env: &'env Env, args: Value) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: SlotArgs = required(args, "listSlotRows args")?;
            s.list_slot_rows(&a)
        })
    }

    /// `listEntityDatedFacts(args)`: resolves `{ active, ended }`, the dated facts of one entity's keys in each branch.
    #[napi]
    pub fn list_entity_dated_facts<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: EntityDatedArgs = required(args, "listEntityDatedFacts args")?;
            s.list_entity_dated_facts(&a)
        })
    }

    /// `listMentionedEntityDatedFacts(args)`: resolves `{ active, ended }`, the dated facts of other entities that mention a phrase.
    #[napi]
    pub fn list_mentioned_entity_dated_facts<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: MentionedDatedArgs = required(args, "listMentionedEntityDatedFacts args")?;
            s.list_mentioned_entity_dated_facts(&a)
        })
    }

    /// `readUnslottedTransitionRows(args)`: resolves the unslotted conversation facts of the pairs that hold a transition cue.
    #[napi]
    pub fn read_unslotted_transition_rows<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: TransitionArgs = required(args, "readUnslottedTransitionRows args")?;
            s.read_unslotted_transition_rows(&a)
        })
    }

    /// `listPoolUnbackedKeys(args)`: resolves the `{ source_id, entity_slug }` pairs with no live page.
    #[napi]
    pub fn list_pool_unbacked_keys<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: UnbackedArgs = required(args, "listPoolUnbackedKeys args")?;
            s.list_pool_unbacked_keys(&a)
        })
    }

    /// `listCallOffCueFacts(args)`: resolves the newest call-off cue rows per pair.
    #[napi]
    pub fn list_call_off_cue_facts<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: CueArgs = required(args, "listCallOffCueFacts args")?;
            s.list_call_off_cue_facts(&a)
        })
    }

    /// `listPoolEntityPairs(args)`: resolves the distinct `{ source_id, entity_slug }` pairs of the pool.
    #[napi]
    pub fn list_pool_entity_pairs<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: PairsArgs = required(args, "listPoolEntityPairs args")?;
            s.list_pool_entity_pairs(&a)
        })
    }

    /// `listPooledFactRows(args)`: resolves the whole rows of the ids the pool admits now.
    #[napi]
    pub fn list_pooled_fact_rows<'env>(
        &self,
        env: &'env Env,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: PooledRowsArgs = required(args, "listPooledFactRows args")?;
            s.list_pooled_fact_rows(&a)
        })
    }
}
