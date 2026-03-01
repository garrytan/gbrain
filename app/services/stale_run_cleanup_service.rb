# Detects ProcessingRuns stuck in "running" state beyond expected duration
# and recovers them by marking as timed out and resetting associated posts.
#
# Runs every 15 minutes via StaleRunCleanupJob (config/recurring.yml).
# Follows the same pattern as StuckEmailDetector.
#
# A run is considered stale when:
#   - status = "running"
#   - started_at > 45 minutes ago (well beyond any job's max timeout)
#   - updated_at > 15 minutes ago (no recent activity — rules out slow-but-alive jobs)
#
# Recovery actions:
#   1. Mark ProcessingRun as "timeout" via ProcessingRun#timeout!
#   2. Reset post.generation_status to "generated" (if content exists) or "failed"
#   3. Clear async_job_type and async_job_started_at
#   4. Alert via Sentry
#
class StaleRunCleanupService
  STALE_STARTED_THRESHOLD = 45.minutes
  STALE_UPDATED_THRESHOLD = 15.minutes

  def detect_and_recover!
    stale_runs = ProcessingRun.running
      .where("started_at < ?", STALE_STARTED_THRESHOLD.ago)
      .where("updated_at < ?", STALE_UPDATED_THRESHOLD.ago)

    results = { runs_recovered: 0, posts_reset: 0 }

    stale_runs.find_each do |run|
      recover_run!(run)
      results[:runs_recovered] += 1
      results[:posts_reset] += 1 if run.post_id.present?
    end

    log_results(results) if results[:runs_recovered] > 0
    results
  end

  private

  def recover_run!(run)
    run.timeout!(final_step: "stale_cleanup")

    return unless run.post

    post = run.post
    has_content = post.structured_content.is_a?(Hash) &&
                  post.structured_content["body"].present?

    post.update!(
      generation_status: has_content ? "generated" : "failed",
      async_job_type: nil,
      async_job_started_at: nil
    )

    Sentry.capture_message(
      "StaleRunCleanupService recovered stuck run",
      level: :warning,
      extra: { run_id: run.id, post_id: post.id, job_type: run.job_type,
               started_at: run.started_at, reset_to: has_content ? "generated" : "failed" }
    )
  end

  def log_results(results)
    Rails.logger.warn("[StaleRunCleanup] Recovered #{results[:runs_recovered]} stuck runs, reset #{results[:posts_reset]} posts")
  end
end
