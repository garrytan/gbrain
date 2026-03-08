# Detects and recovers stuck processing state across the ingestion pipeline.
# Runs every 15 minutes via StaleRunCleanupJob (config/recurring.yml).
#
#   detect_and_recover!
#   │
#   ├── Phase 1: Stale ProcessingRuns
#   │   └── running > 45min + no activity > 15min → timeout! + reset post
#   │
#   ├── Phase 2: Stuck XPosts
#   │   └── processing_step = "generating" AND processing_attempted_at < 2h
#   │       ├─► Reset xpost → processing_step: "failed"
#   │       └─► Reset linked Post if gen="generating" AND no async_job_started_at
#   │
#   ├── Phase 3: Stuck Posts (orphaned)
#   │   └── generation_status = "generating" AND no async_job_started_at AND updated_at < 2h
#   │       └─► Reset → generation_status: "failed"
#   │
#   └── Phase 4: Retry failed posts
#       └── Posts at "failed" > 30min cooldown → PostReingestJob
#           ├ < max retries?
#           ├ error not repeated?
#           └ has content_bundle?
#
class StaleRunCleanupService
  STALE_STARTED_THRESHOLD = 45.minutes
  STALE_UPDATED_THRESHOLD = 15.minutes
  STUCK_GENERATING_THRESHOLD = 2.hours
  FAILED_COOLDOWN = 30.minutes

  def detect_and_recover!
    stale_runs = ProcessingRun.running
      .where("started_at < ?", STALE_STARTED_THRESHOLD.ago)
      .where("updated_at < ?", STALE_UPDATED_THRESHOLD.ago)

    results = { runs_recovered: 0, posts_reset: 0, xposts_recovered: 0,
                 orphaned_posts_recovered: 0, posts_retried: 0 }

    # Phase 1: Stale ProcessingRuns
    stale_runs.find_each do |run|
      recover_run!(run)
      results[:runs_recovered] += 1
      results[:posts_reset] += 1 if run.post_id.present?
    end

    # Phase 2: Stuck XPosts at "generating" with no active job
    results[:xposts_recovered] = recover_stuck_xposts!

    # Phase 3: Stuck Posts at "generating" without async_job_started_at
    results[:orphaned_posts_recovered] = recover_stuck_posts!

    # Phase 4: Retry failed posts (picks up newly-failed from phases 2+3)
    retry_results = retry_failed_posts!
    results[:posts_retried] = retry_results[:retried]

    log_results(results) if results.values.any?(&:positive?)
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

  # Phase 2: XPosts stuck at "generating" for > 2 hours.
  # These fell through all safety nets — the ProcessJob either crashed (OOM, deploy)
  # or the rescue block failed (DB connection lost during error handling).
  # Resetting to "failed" feeds into retry_failed_posts! on the next cycle.
  def recover_stuck_xposts!
    stuck = XPost.where(processing_step: "generating")
      .where("processing_attempted_at < ?", STUCK_GENERATING_THRESHOLD.ago)

    count = 0
    stuck.find_each do |xpost|
      xpost.update!(
        processing_step: "failed",
        processing_error: "Stuck in generating — auto-recovered by StaleRunCleanupService"
      )

      # Also reset the linked Post if it's stuck at "generating" without an active admin job
      post = xpost.post_id.present? ? Post.find_by(id: xpost.post_id) : nil
      if post && post.generation_status == "generating" && post.async_job_started_at.nil?
        post.update!(generation_status: "failed", async_job_type: nil)
      end

      Sentry.capture_message(
        "StaleRunCleanupService recovered stuck XPost",
        level: :warning,
        extra: { xpost_id: xpost.id, post_id: xpost.post_id,
                 processing_attempted_at: xpost.processing_attempted_at&.iso8601 }
      )
      count += 1
    end
    count
  end

  # Phase 3: Posts stuck at "generating" without async_job_started_at for > 2 hours.
  # These are posts created by ProcessJob (not admin reingest) where the generation
  # never completed. The admin-level staleness check (GenerationStalenessDetector)
  # only fires on page visit and requires async_job_started_at to be set.
  def recover_stuck_posts!
    stuck = Post.where(generation_status: "generating")
      .where(async_job_started_at: nil)
      .where("updated_at < ?", STUCK_GENERATING_THRESHOLD.ago)

    count = 0
    stuck.find_each do |post|
      post.update!(generation_status: "failed", async_job_type: nil)

      Sentry.capture_message(
        "StaleRunCleanupService recovered orphaned stuck post",
        level: :warning,
        extra: { post_id: post.id, title: post.title&.truncate(80),
                 updated_at: post.updated_at_before_last_save&.iso8601 }
      )
      count += 1
    end
    count
  end

  def retry_failed_posts!
    max_retries = AppConstants.max_retry_count
    failed_posts = Post.where(generation_status: "failed")
      .where("updated_at < ?", FAILED_COOLDOWN.ago)

    skip_reasons = Hash.new(0)
    retried = 0

    failed_posts.find_each do |post|
      unless post.content_bundle_id.present?
        skip_reasons[:no_bundle] += 1
        next
      end

      failed_runs = post.processing_runs.where(status: %w[failed timeout])
      failed_count = failed_runs.count

      if failed_count >= max_retries
        skip_reasons[:max_retries] += 1
        alert_gave_up(post, failed_runs) unless post_already_alerted?(post, failed_runs)
        next
      end

      if same_error_repeated?(failed_runs)
        skip_reasons[:same_error] += 1
        next
      end

      retry_post!(post)
      retried += 1
    end

    if retried > 0 || skip_reasons.values.sum > 0
      parts = ["Retried #{retried}"]
      parts << "skipped #{skip_reasons.values.sum}" if skip_reasons.values.sum > 0
      skip_details = skip_reasons.map { |reason, count| "#{count} #{reason}" }.join(", ")
      parts << "(#{skip_details})" if skip_details.present?
      Rails.logger.warn("[StaleRunCleanup] Failed post retry: #{parts.join(', ')}")
    end

    { retried: retried, skip_reasons: skip_reasons }
  end

  def same_error_repeated?(failed_runs)
    recent = failed_runs.order(created_at: :desc).limit(2).to_a
    return false if recent.size < 2

    recent[0].error_class == recent[1].error_class &&
      recent[0].error_message == recent[1].error_message
  end

  def retry_post!(post)
    post.update!(
      generation_status: "reingesting",
      async_job_type: nil,
      async_job_started_at: nil
    )
    PostReingestJob.perform_later(post.id)

    Sentry.capture_message(
      "StaleRunCleanupService auto-retrying failed post",
      level: :info,
      extra: { post_id: post.id, title: post.title&.truncate(80),
               failed_run_count: post.processing_runs.where(status: %w[failed timeout]).count }
    )
  end

  def alert_gave_up(post, failed_runs)
    last_run = failed_runs.order(created_at: :desc).first
    Sentry.capture_message(
      "Post exhausted auto-retries",
      level: :warning,
      extra: {
        post_id: post.id,
        title: post.title&.truncate(80),
        failed_run_count: failed_runs.count,
        last_error_class: last_run&.error_class,
        last_error_message: last_run&.error_message&.truncate(200)
      }
    )
  end

  # Avoid sending "gave up" alert repeatedly for the same post.
  # If the most recent failed run hasn't changed since last check, we already alerted.
  def post_already_alerted?(post, failed_runs)
    last_run = failed_runs.order(created_at: :desc).first
    return false unless last_run

    # If the last run was created before the cooldown window, we've already seen it
    last_run.created_at < FAILED_COOLDOWN.ago
  end

  def log_results(results)
    parts = []
    parts << "Recovered #{results[:runs_recovered]} stuck runs, reset #{results[:posts_reset]} posts" if results[:runs_recovered] > 0
    parts << "Recovered #{results[:xposts_recovered]} stuck XPosts" if results[:xposts_recovered] > 0
    parts << "Recovered #{results[:orphaned_posts_recovered]} orphaned stuck posts" if results[:orphaned_posts_recovered] > 0
    parts << "Retried #{results[:posts_retried]} failed posts" if results[:posts_retried] > 0
    Rails.logger.warn("[StaleRunCleanup] #{parts.join('. ')}")
  end
end
