module PostStaleJobDetection
  extend ActiveSupport::Concern

  # Per-job-type timeouts for stale detection
  STALE_JOB_TIMEOUTS = {
    "fact_checking" => 15.minutes,
    "reingesting" => 45.minutes,
    "writer_edit" => 20.minutes
  }.freeze
  STALE_JOB_DEFAULT_TIMEOUT = 45.minutes

  # Post-specific active statuses — all PROCESSING_STATUSES from the React side
  POST_ACTIVE_STATUSES = %w[
    generating reingesting fact_checking comparing_versions
    step_1_urls step_2_discovery step_3_parallel_io step_4_generation
    phase_1_research phase_2_write phase_3_source_audit phase_3_fact_check
  ].freeze

  private

  # Atomically sweep a stuck post back to "failed" if its async job has been
  # running past the timeout. Single UPDATE clears generation_status,
  # async_job_type, and async_job_started_at together so we can't end up
  # half-cleared.
  def clear_stale_async_job!(post)
    return unless POST_ACTIVE_STATUSES.include?(post.generation_status.to_s)

    timeout = STALE_JOB_TIMEOUTS[post.async_job_type] || STALE_JOB_DEFAULT_TIMEOUT

    # Primary: admin-triggered jobs track async_job_started_at
    if post.async_job_started_at.present? && post.async_job_started_at < timeout.ago
      rows = Post.where(id: post.id, generation_status: POST_ACTIVE_STATUSES)
        .update_all(
          generation_status: "failed",
          async_job_type: nil,
          async_job_started_at: nil
        )

      if rows > 0
        Rails.logger.warn "[StaleJobSweeper] Cleared stale async job for Post##{post.id} " \
                          "(type=#{post.async_job_type}, started=#{post.async_job_started_at&.iso8601}, " \
                          "timeout=#{timeout.inspect})"
        begin
          stuck_run = post.processing_runs.where(status: "running").order(created_at: :desc).first
          stuck_run&.timeout!(final_step: "admin_stale_sweep")
        rescue => e
          Rails.logger.error "[StaleJobSweeper] timeout! failed for Post##{post.id}: #{e.class}: #{e.message}"
        end
        post.reload
      end
      return
    end

    # Fallback: auto-gen posts (GeneratePostFromBundleJob) never set
    # async_job_started_at, so fall back to updated_at > default timeout.
    if post.async_job_started_at.nil?
      rows = Post.where(id: post.id, async_job_started_at: nil)
        .where(generation_status: POST_ACTIVE_STATUSES)
        .where("updated_at < ?", STALE_JOB_DEFAULT_TIMEOUT.ago)
        .update_all(generation_status: "failed", async_job_type: nil)
      post.reload if rows > 0
    end
  rescue => e
    Rails.logger.error "[StaleJobSweeper] Failed to clear stale async job for Post##{post.id}: #{e.class}: #{e.message}"
  end
end
