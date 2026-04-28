# frozen_string_literal: true

module Newsrooms
  module Sources
    module X
      # The "sync" resource for a single (newsroom, x_account) pair.
      #
      #   GET  /newsrooms/:slug/sources/x/:x_id/posts/sync
      #     → status: last sync, in-flight jobs, recent runs, recent ingestions
      #
      #   POST /newsrooms/:slug/sources/x/:x_id/posts/sync
      #     → enqueue an XIngestionJob scoped to this newsroom only
      class SyncsController < Newsrooms::BaseController
        permit roles: [:admin]

        # Pipeline step buckets for status display + actionability.
        # In sync with XPost::STUCK_PROCESSING_STEPS and XPostIngestion's
        # processing_step enum.
        ACTIVE_STEPS = %w[ingesting parallel_io checking_completeness evaluating generating].freeze
        TERMINAL_OK_STEPS = %w[complete corpus_only worthy bundle_ready ingested].freeze
        TERMINAL_SKIP_STEPS = %w[not_worthy skipped merged].freeze
        STUCK_AFTER = 2.hours

        before_action :load_x_account

        def show
          @last_synced_at = @x_account.last_synced_at

          ingestion_scope = ::XPostIngestion
            .where(newsroom_id: @newsroom.id)
            .joins(:x_post)
            .where(x_posts: { x_account_id: @x_account.id })

          # Bucketed counts: tells the editor at a glance "is anything broken?"
          @counts = {
            total: ingestion_scope.count,
            completed: ingestion_scope.where(processing_step: TERMINAL_OK_STEPS).count,
            filtered: ingestion_scope.where(processing_step: TERMINAL_SKIP_STEPS).count,
            in_flight: ingestion_scope.where(processing_step: ACTIVE_STEPS)
              .where("processing_attempted_at IS NULL OR processing_attempted_at >= ?", STUCK_AFTER.ago).count,
            stuck: ingestion_scope.where(processing_step: ACTIVE_STEPS)
              .where("processing_attempted_at < ?", STUCK_AFTER.ago).count,
            failed: ingestion_scope.where(processing_step: "failed").count,
            pending_classification: ingestion_scope.where(processing_step: "pending").count
          }

          # Needs-attention: rows the editor can actually do something about.
          # Stuck (active step but not touched in 2h+) OR explicitly failed.
          @needs_attention = ingestion_scope
            .where(
              "(processing_step IN (?) AND processing_attempted_at < ?) OR processing_step = ?",
              ACTIVE_STEPS, STUCK_AFTER.ago, "failed"
            )
            .order(updated_at: :desc)
            .includes(:x_post, :post)
            .limit(20)

          # Queue depth (ProcessJobs scoped to this newsroom). Tells the editor
          # how much work is currently in the SolidQueue waiting to run.
          arg_match = "%\"newsroom_id\":#{@newsroom.id}%"
          ready_count = ::SolidQueue::ReadyExecution
            .joins(:job)
            .where(solid_queue_jobs: { class_name: %w[ProcessJob XIngestionJob], finished_at: nil })
            .where("solid_queue_jobs.arguments LIKE ?", arg_match)
            .count
          claimed_count = ::SolidQueue::ClaimedExecution
            .joins(:job)
            .where(solid_queue_jobs: { class_name: %w[ProcessJob XIngestionJob], finished_at: nil })
            .where("solid_queue_jobs.arguments LIKE ?", arg_match)
            .count
          @queued_jobs = ready_count + claimed_count

          @recent_runs = ::ProcessingRun
            .where(job_type: "XIngestionJob")
            .where("metadata->>'x_account_id' = ?", @x_account.id.to_s)
            .order(started_at: :desc)
            .limit(10)
        end

        def create
          ::XIngestionJob.perform_later(@x_account.id, newsroom_id: @newsroom.id)
          redirect_to newsrooms_sources_x_sync_path(@newsroom, @newsroom_x_account),
            notice: "Sync queued for @#{@x_account.username}. Refresh this page to track progress.",
            status: :see_other
        end

        # Re-enqueue a single stuck or failed ingestion. Scoped to this
        # (newsroom, x_account) so cross-newsroom or cross-account IDs return
        # 404 — admins can only retry rows in their own pipeline.
        def retry
          ingestion = ::XPostIngestion
            .where(newsroom_id: @newsroom.id)
            .joins(:x_post)
            .where(x_posts: { x_account_id: @x_account.id })
            .find(params[:ingestion_id])

          # Reuse the same concurrency key shape as the per-newsroom fan-out
          # in XIngestionJob — keeps GL+RA from colliding on the same tweet.
          conv_or_tweet = ingestion.x_post.conversation_id || ingestion.x_post.tweet_id
          key = "#{@newsroom.id}:#{conv_or_tweet}"
          ::ProcessJob.perform_later(ingestion.x_post_id, key, { newsroom_id: @newsroom.id })

          redirect_to newsrooms_sources_x_sync_path(@newsroom, @newsroom_x_account),
            notice: "Retry queued for tweet ##{ingestion.x_post.tweet_id}.",
            status: :see_other
        end

        private

        def load_x_account
          @newsroom_x_account = @newsroom.newsroom_x_accounts.find(params[:x_id])
          @x_account = @newsroom_x_account.x_account
        end
      end
    end
  end
end
