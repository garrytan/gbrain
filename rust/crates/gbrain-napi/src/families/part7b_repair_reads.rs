//! The repair and purge-mirror reads of part 7b (7.3, 7.5): the failed-writes scans over the request journal, the
//! attribution backfill's batch read and fill, and the reads the restore's purge-mirror replay makes. Store side:
//! `gbrain_store::persistence::failed_write_scans`, `repair_attribution`, `jobs::facts_absorb_run` and
//! `trust::belief_purge_mirror`; the statements they stand for are in `src/core/engine-sql/part7b-7375-r.ts`.
//!
//! One `#[napi] impl Brain` block per family file; `families/mod.rs` lists every family once.

use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;

use super::takes::bigint;
use crate::store_binding::Brain;

/// The id bounds of a batch as the SQL engines bind them: a JavaScript number is sent as the text `String(n)` and Postgres reads
/// that text as a bigint, so a bound past 2^53 means the decimal digits JavaScript prints, not the exact value the double holds.
fn id_range(
    member: &str,
    first: f64,
    last: f64,
) -> Result<(i64, i64), gbrain_store::error::StoreError> {
    Ok((
        bigint(first, &format!("{member} first"))?,
        bigint(last, &format!("{member} last"))?,
    ))
}

#[napi]
impl Brain {
    /// `listFactExtractionRequests(sourceIds, digests)`.
    #[napi]
    pub fn list_fact_extraction_requests<'env>(
        &self,
        env: &'env Env,
        source_ids: Vec<String>,
        digests: Vec<String>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.list_fact_extraction_requests(&source_ids, &digests)
        })
    }

    /// `readFactsAbsorbRun(key)`: `{ status, data }` or null.
    #[napi]
    pub fn read_facts_absorb_run<'env>(
        &self,
        env: &'env Env,
        key: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.read_facts_absorb_run(&key))
    }

    /// `listLostCallerWrites(sourceIds, replayable)`.
    #[napi]
    pub fn list_lost_caller_writes<'env>(
        &self,
        env: &'env Env,
        source_ids: Vec<String>,
        replayable: Vec<String>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.list_lost_caller_writes(&source_ids, &replayable)
        })
    }

    /// `listCommittedSlugSpans(sourceIds, slugs, removals)`.
    #[napi]
    pub fn list_committed_slug_spans<'env>(
        &self,
        env: &'env Env,
        source_ids: Vec<String>,
        slugs: Vec<String>,
        removals: Vec<String>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.list_committed_slug_spans(&source_ids, &slugs, &removals)
        })
    }

    /// `listCommittedDigestSpans(sourceIds, slugs, digests)`.
    #[napi]
    pub fn list_committed_digest_spans<'env>(
        &self,
        env: &'env Env,
        source_ids: Vec<String>,
        slugs: Vec<String>,
        digests: Vec<String>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.list_committed_digest_spans(&source_ids, &slugs, &digests)
        })
    }

    /// `listLaterRequestCounts(ids)`.
    #[napi]
    pub fn list_later_request_counts<'env>(
        &self,
        env: &'env Env,
        ids: Vec<String>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.list_later_request_counts(&ids))
    }

    /// `readPageUpdatedAfter(sourceId, slug, at)`: `at` is an ISO timestamp.
    #[napi]
    pub fn read_page_updated_after<'env>(
        &self,
        env: &'env Env,
        source_id: String,
        slug: String,
        at: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.read_page_updated_after(&source_id, &slug, &at)
        })
    }

    /// `listSupersedingRequests(ids)`.
    #[napi]
    pub fn list_superseding_requests<'env>(
        &self,
        env: &'env Env,
        ids: Vec<String>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.list_superseding_requests(&ids))
    }

    /// `listProvenAttributionBatch(table, sourceIds, first, last)`.
    #[napi]
    pub fn list_proven_attribution_batch<'env>(
        &self,
        env: &'env Env,
        table: String,
        source_ids: Vec<String>,
        first: f64,
        last: f64,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let (first, last) = id_range("listProvenAttributionBatch", first, last)?;
            s.list_proven_attribution_batch(&table, &source_ids, first, last)
        })
    }

    /// `fillProvenAttribution(table, sourceIds, first, last)`: the ids filled.
    #[napi]
    pub fn fill_proven_attribution<'env>(
        &self,
        env: &'env Env,
        table: String,
        source_ids: Vec<String>,
        first: f64,
        last: f64,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let (first, last) = id_range("fillProvenAttribution", first, last)?;
            s.fill_proven_attribution(&table, &source_ids, first, last)
        })
    }

    /// `readReplayedPage(intent, ledger)`: the page a page-scope purge intent names, or null.
    #[napi]
    pub fn read_replayed_page<'env>(
        &self,
        env: &'env Env,
        source_id: String,
        content_hashes: Vec<String>,
        lifetimes: Vec<String>,
        slug: Option<String>,
        ledger: bool,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.read_replayed_page(
                &source_id,
                &content_hashes,
                &lifetimes,
                slug.as_deref(),
                ledger,
            )
        })
    }

    /// `listFactsByFingerprint(sourceId, factHash, visibility, subject)`.
    #[napi]
    pub fn list_facts_by_fingerprint<'env>(
        &self,
        env: &'env Env,
        source_id: String,
        fact_hash: String,
        visibility: String,
        subject: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.list_facts_by_fingerprint(&source_id, &fact_hash, &visibility, &subject)
        })
    }

    /// `listTakesByFingerprint(sourceId, claimHash, subject)`.
    #[napi]
    pub fn list_takes_by_fingerprint<'env>(
        &self,
        env: &'env Env,
        source_id: String,
        claim_hash: String,
        subject: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.list_takes_by_fingerprint(&source_id, &claim_hash, &subject)
        })
    }

    /// `listPagesBySlugsOrIds(sourceId, slugs, pageIds)`.
    #[napi]
    pub fn list_pages_by_slugs_or_ids<'env>(
        &self,
        env: &'env Env,
        source_id: String,
        slugs: Vec<String>,
        page_ids: Vec<i64>,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.list_pages_by_slugs_or_ids(&source_id, &slugs, &page_ids)
        })
    }

    /// `readKnownFactBeliefKey(sourceId, claimFp)`: `{ subject_key, slug, page_lifetime }` or null.
    #[napi]
    pub fn read_known_fact_belief_key<'env>(
        &self,
        env: &'env Env,
        source_id: String,
        claim_fp: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.read_known_fact_belief_key(&source_id, &claim_fp)
        })
    }

    /// `hasPurgeTombstoneForRequest(requestId)`.
    #[napi]
    pub fn has_purge_tombstone_for_request<'env>(
        &self,
        env: &'env Env,
        request_id: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| s.has_purge_tombstone_for_request(&request_id))
    }

    /// `hasCoverageBeliefEvent(sourceId, incarnation)`.
    #[napi]
    pub fn has_coverage_belief_event<'env>(
        &self,
        env: &'env Env,
        source_id: String,
        incarnation: String,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            s.has_coverage_belief_event(&source_id, &incarnation)
        })
    }

    /// `listRestoreCoverageEvents()`.
    #[napi]
    pub fn list_restore_coverage_events<'env>(&self, env: &'env Env) -> napi::Result<Object<'env>> {
        self.run(env, |s| s.list_restore_coverage_events())
    }

    /// `listFactPurgeTombstones()` (native `listNamedFactPurgeTombstones`).
    #[napi]
    pub fn list_named_fact_purge_tombstones<'env>(
        &self,
        env: &'env Env,
    ) -> napi::Result<Object<'env>> {
        self.run(env, |s| s.list_named_fact_purge_tombstones())
    }

    /// `listTakePurgeTombstones()` (native `listNamedTakePurgeTombstones`).
    #[napi]
    pub fn list_named_take_purge_tombstones<'env>(
        &self,
        env: &'env Env,
    ) -> napi::Result<Object<'env>> {
        self.run(env, |s| s.list_named_take_purge_tombstones())
    }

    /// `listPagePurgeTombstones()` (native `listNamedPagePurgeTombstones`).
    #[napi]
    pub fn list_named_page_purge_tombstones<'env>(
        &self,
        env: &'env Env,
    ) -> napi::Result<Object<'env>> {
        self.run(env, |s| s.list_named_page_purge_tombstones())
    }

    /// `listAllSourceIncarnations()`.
    #[napi]
    pub fn list_all_source_incarnations<'env>(&self, env: &'env Env) -> napi::Result<Object<'env>> {
        self.run(env, |s| s.list_all_source_incarnations())
    }
}
