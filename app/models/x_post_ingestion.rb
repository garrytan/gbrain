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

  # Back-compat: mirror pipeline state to the legacy XPost columns for the
  # GL ingestion only. Admin views and StaleRunCleanupService still read
  # these columns directly during the per-newsroom transition; the dual-write
  # keeps them in sync until they migrate to XPostIngestion JOINs in a
  # follow-up cleanup commit.
  after_save :mirror_to_legacy_xpost_columns

  # Morph the per-newsroom Sync status page when this ingestion changes —
  # rows leave Needs Attention as they transition out of stuck steps,
  # the recent-runs panel updates, queue counts shift.
  after_save_commit :broadcast_sync_refresh, if: :saved_change_to_processing_step?

  # Columns that exist on both tables and should stay in sync for the GL row.
  XPOST_LEGACY_MIRROR_COLUMNS = %w[
    processing_step processing_error processing_attempted_at
    bundle_created_at post_generated_at
    can_retry degraded_reason degraded_details
    content_source_id content_bundle_id post_id
  ].freeze

  private

  def mirror_to_legacy_xpost_columns
    gl = Newsroom.default
    return unless gl && newsroom_id == gl.id

    # On CREATE, mirror every relevant column whose value is non-nil so XPost
    # picks up DB defaults that exist here but not on XPost (e.g. can_retry
    # default true here vs default false there). Skipping nil values prevents
    # mirroring `processing_step: nil` over XPost's "pending" default during
    # the create-time mirror, which would otherwise wipe the legacy default.
    # On UPDATE, mirror only what actually changed (nil writes are intentional).
    cols_to_mirror = if previously_new_record?
      XPOST_LEGACY_MIRROR_COLUMNS.reject { |col| self[col].nil? }
    else
      saved_changes.keys & XPOST_LEGACY_MIRROR_COLUMNS
    end
    return if cols_to_mirror.empty?

    legacy_attrs = cols_to_mirror.each_with_object({}) { |col, h| h[col] = self[col] }
    XPost.where(id: x_post_id).update_all(legacy_attrs.merge(updated_at: Time.current))
  end

  def broadcast_sync_refresh
    join = NewsroomXAccount.find_by(newsroom_id: newsroom_id, x_account_id: x_post&.x_account_id)
    return unless join
    Turbo::StreamsChannel.broadcast_refresh_later_to([join, :sync])
  rescue => e
    Rails.logger.warn "[XPostIngestion##{id}] sync broadcast failed: #{e.class}: #{e.message}"
  end
end
