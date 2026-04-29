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

        # Active pipeline steps. Used to detect stuck rows (mid-pipeline, not
        # touched in STUCK_AFTER+). Includes the brief "between phases" states
        # (ingested, bundle_ready, worthy) so a stall waiting for the next
        # async job to pick up surfaces as Stuck instead of staying invisible.
        # Cross-reference: XPostIngestion processing_step enum (see model docs).
        ACTIVE_STEPS = %w[
          ingesting ingested parallel_io checking_completeness
          bundle_ready evaluating worthy generating
        ].freeze
        STUCK_AFTER = 2.hours

        before_action :load_x_account

        def show
          @last_synced_at = @x_account.last_synced_at

          # Needs-attention: ingestions the admin can act on.
          # Stuck (active step, not touched in 2h+) OR explicitly failed.
          # NOTE: x_posts has its own processing_step/processing_attempted_at
          # columns (legacy dual-write). The JOIN makes the unqualified raw
          # SQL refs ambiguous on Postgres, so we explicitly target the
          # x_post_ingestions table here.
          @needs_attention = ::XPostIngestion
            .where(newsroom_id: @newsroom.id)
            .joins(:x_post)
            .where(x_posts: { x_account_id: @x_account.id })
            .where(
              "(x_post_ingestions.processing_step IN (?) AND x_post_ingestions.processing_attempted_at < ?) " \
              "OR x_post_ingestions.processing_step = ?",
              ACTIVE_STEPS, STUCK_AFTER.ago, "failed"
            )
            .order(updated_at: :desc)
            .includes(:x_post, :post)
            .limit(20)

          @queued_jobs = solid_queue_depth_for_newsroom

          @recent_runs = ::ProcessingRun
            .where(job_type: "XIngestionJob")
            .where("metadata->>'x_account_id' = ?", @x_account.id.to_s)
            .order(started_at: :desc)
            .limit(10)
        end

        def create
          ::XIngestionJob.perform_later(@x_account.id, newsroom_id: @newsroom.id)
          # No flash notice — the page morphs to reflect the new ProcessingRun
          # and queue depth. Pattern mirrors Newsrooms::Posts::ApprovalsController.
          redirect_to newsrooms_sources_x_sync_path(@newsroom, @newsroom_x_account),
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

          # No flash — ingestion broadcasts a refresh as it transitions away
          # from a stuck step, so the row morphs out of Needs Attention.
          redirect_to newsrooms_sources_x_sync_path(@newsroom, @newsroom_x_account),
            status: :see_other
        end

        private

        def load_x_account
          @newsroom_x_account = @newsroom.newsroom_x_accounts.find(params[:x_id])
          @x_account = @newsroom_x_account.x_account
        end

        # ProcessJobs + XIngestionJobs queued or running for this newsroom.
        # Match the JSON-encoded `newsroom_id:` argument with a trailing
        # delimiter so newsroom 1 doesn't pick up newsroom 10/12.
        # NOTE: parens around the OR are required — AR ANDs each `.where`
        # element, and SQL AND binds tighter than OR. Without them, the
        # second LIKE escapes the class_name + finished_at scoping.
        # Returns 0 if the SolidQueue tables aren't present (test env
        # without the queue shard migrated). Pre-checking via
        # `data_source_exists?` avoids running the failing query at all —
        # rescuing post-hoc would leave the AR connection's transaction in
        # an aborted state, poisoning later queries in the same request.
        def solid_queue_depth_for_newsroom
          return 0 unless solid_queue_tables_available?
          arg_match_comma = "%\"newsroom_id\":#{@newsroom.id},%"
          arg_match_close = "%\"newsroom_id\":#{@newsroom.id}}%"
          like_clause = "(solid_queue_jobs.arguments LIKE ? OR solid_queue_jobs.arguments LIKE ?)"
          klasses = %w[ProcessJob XIngestionJob]
          ready = ::SolidQueue::ReadyExecution
            .joins(:job)
            .where(solid_queue_jobs: { class_name: klasses, finished_at: nil })
            .where(like_clause, arg_match_comma, arg_match_close).count
          claimed = ::SolidQueue::ClaimedExecution
            .joins(:job)
            .where(solid_queue_jobs: { class_name: klasses, finished_at: nil })
            .where(like_clause, arg_match_comma, arg_match_close).count
          ready + claimed
        end

        def solid_queue_tables_available?
          conn = ::SolidQueue::Job.connection
          conn.data_source_exists?("solid_queue_jobs") &&
            conn.data_source_exists?("solid_queue_ready_executions") &&
            conn.data_source_exists?("solid_queue_claimed_executions")
        rescue StandardError => e
          Rails.logger.warn "[SyncsController] SolidQueue introspection failed: #{e.class}: #{e.message.truncate(120)}"
          false
        end
      end
    end
  end
end
