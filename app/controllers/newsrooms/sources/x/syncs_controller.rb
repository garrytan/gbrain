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

        before_action :load_x_account

        def show
          @last_synced_at = @x_account.last_synced_at

          # Recent ingestion pipeline runs for this newsroom × x_account.
          @recent_ingestions = ::XPostIngestion
            .where(newsroom_id: @newsroom.id)
            .joins(:x_post)
            .where(x_posts: { x_account_id: @x_account.id })
            .order(updated_at: :desc)
            .limit(20)
            .includes(:x_post, :post)

          # In-flight ProcessJobs targeting this newsroom (by concurrency key
          # prefix; see XIngestionJob#fan_out_concurrent which sets the key
          # to "<newsroom_id>:<conversation_id_or_tweet_id>").
          # Use ready_executions / claimed_executions to detect active work.
          ready_count = ::SolidQueue::ReadyExecution
            .joins(:job)
            .where(solid_queue_jobs: { class_name: %w[ProcessJob XIngestionJob], finished_at: nil })
            .where("solid_queue_jobs.arguments LIKE ?", "%\"newsroom_id\":#{@newsroom.id}%")
            .count
          claimed_count = ::SolidQueue::ClaimedExecution
            .joins(:job)
            .where(solid_queue_jobs: { class_name: %w[ProcessJob XIngestionJob], finished_at: nil })
            .where("solid_queue_jobs.arguments LIKE ?", "%\"newsroom_id\":#{@newsroom.id}%")
            .count
          @in_flight = ready_count + claimed_count

          # Recent ProcessingRuns for this account (XIngestionJob runs target
          # the X account, not a specific newsroom — show recent overall
          # runs so editors can see when the last sync fetched tweets).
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

        private

        def load_x_account
          @newsroom_x_account = @newsroom.newsroom_x_accounts.find(params[:x_id])
          @x_account = @newsroom_x_account.x_account
        end
      end
    end
  end
end
