# frozen_string_literal: true

class XPostIngestion < ApplicationRecord
  # == Data Documentation ==
  # Per-newsroom pipeline state for ingesting an XPost (a cached tweet).
  # Each row tracks one newsroom's view of one tweet through the pipeline:
  # crawl, bundle creation, worthiness evaluation, post generation.
  #
  # XPost itself is a cache of the upstream tweet (one row per tweet_id),
  # newsroom-agnostic. This join table holds the per-newsroom processing
  # state that used to live on XPost columns directly.
  #
  # == Status Lifecycle: processing_step ==
  # pending → ingesting → ingested → parallel_io → checking_completeness
  #         → bundle_ready → evaluating → worthy/not_worthy → generating → complete
  # Terminal: complete, corpus_only, skipped, merged, failed
  #
  # == Key Columns ==
  # x_post_id: FK → XPost. The tweet being ingested.
  # newsroom_id: FK → Newsroom. The newsroom this pipeline run belongs to.
  # content_source_id: FK → ContentSource (per-newsroom). The source row created.
  # content_bundle_id: FK → ContentBundle (per-newsroom). The bundle created.
  # post_id: FK → Post (per-newsroom). The generated post.
  # processing_step: Enum. Pipeline state.
  # processing_error: Text. Most recent error message.
  # processing_attempted_at: Timestamp. Last attempt time.
  # bundle_created_at: Timestamp. When the bundle was created.
  # post_generated_at: Timestamp. When the post was generated.
  # can_retry: Boolean. Whether the pipeline can retry on failure.
  # degraded_reason: String. Reason for degraded mode.
  # degraded_details: JSONB. Additional degraded-mode context.

  belongs_to :x_post
  belongs_to :newsroom
  belongs_to :content_source, optional: true
  belongs_to :content_bundle, optional: true
  belongs_to :post, optional: true

  # Mirrors XPost.processing_step enum so legacy code reading XPost.processing_step
  # and new code reading XPostIngestion.processing_step understand the same vocabulary.
  enum :processing_step, {
    pending: "pending",
    ingesting: "ingesting",
    ingested: "ingested",
    parallel_io: "parallel_io",
    checking_completeness: "checking_completeness",
    bundle_ready: "bundle_ready",
    evaluating: "evaluating",
    worthy: "worthy",
    not_worthy: "not_worthy",
    generating: "generating",
    complete: "complete",
    corpus_only: "corpus_only",
    skipped: "skipped",
    merged: "merged",
    failed: "failed"
  }, prefix: :step

  validates :x_post_id, uniqueness: { scope: :newsroom_id }

  scope :for_newsroom, ->(newsroom) { where(newsroom: newsroom) }
end
