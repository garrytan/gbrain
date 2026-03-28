module Newsrooms
  module Posts
    module Concerns
      module StaleJobDetection
        extend ActiveSupport::Concern

        STALE_JOB_TIMEOUTS = {
          "fact_checking" => 15.minutes,
          "reingesting" => 45.minutes,
          "writer_edit" => 20.minutes
        }.freeze
        STALE_JOB_DEFAULT_TIMEOUT = 45.minutes

        POST_ACTIVE_STATUSES = %w[
          generating reingesting fact_checking comparing_versions
          step_1_urls step_2_discovery step_3_parallel_io step_4_generation
          phase_1_research phase_2_write phase_3_source_audit phase_3_fact_check
        ].freeze

        private

        def clear_stale_async_job!(post)
          timeout = STALE_JOB_TIMEOUTS[post.async_job_type] || STALE_JOB_DEFAULT_TIMEOUT

          clear_stale_generation!(post,
            status_field: :generation_status,
            active_values: POST_ACTIVE_STATUSES,
            timeout: timeout,
            started_field: :async_job_started_at,
            failed_status: "failed",
            on_stale: ->(p) {
              stuck_run = p.processing_runs.where(status: "running").order(created_at: :desc).first
              stuck_run&.timeout!(final_step: "admin_stale_sweep")
              p.update_columns(async_job_type: nil, async_job_started_at: nil)
            })

          if post.async_job_started_at.nil? && POST_ACTIVE_STATUSES.include?(post.generation_status)
            rows = Post.where(id: post.id, async_job_started_at: nil)
              .where(generation_status: POST_ACTIVE_STATUSES)
              .where("updated_at < ?", STALE_JOB_DEFAULT_TIMEOUT.ago)
              .update_all(generation_status: "failed", async_job_type: nil)
            post.reload if rows > 0
          end
        end
      end
    end
  end
end
