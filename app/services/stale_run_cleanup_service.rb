# Detects and recovers stuck processing state across the ingestion pipeline.
# Runs every 15 minutes via StaleRunCleanupJob (config/recurring.yml).
#
#   detect_and_recover!
#   │
#   ├── Phase 1: Stale ProcessingRuns
#   │   └── running > 45min + no activity > 15min → timeout! + reset post
#   │       └── Bundle fallback: if run.post nil, finds post via content_bundle
#   │       └─► If post has content → set "generated" + enqueue featured image gen
#   │
#   ├── Phase 2: Stuck XPosts
#   │   └── processing_step IN STUCK_PROCESSING_STEPS AND processing_attempted_at < 2h
#   │       ├─► Find post via xpost.post_id OR xpost.content_bundle.post (orphan repair)
#   │       ├─► Reset xpost → processing_step: "failed" (+ repair post_id if orphaned)
#   │       ├─► Reset linked Post if gen IN STUCK_GENERATION_STATUSES AND no async_job_started_at
#   │       └─► Enqueue featured image gen if post is "generated"/"edited"
#   │
#   ├── Phase 3: Stuck Posts (any processing status)
#   │   └── generation_status IN STUCK_GENERATION_STATUSES AND updated_at < 2h
#   │       AND (no async_job_started_at OR async_job_started_at < 2h)
#   │       └─► Reset → has content? "generated" : "failed"
#   │
#   ├── Phase 3b: Orphaned Posts (processing status + nil async_job = definitively stuck)
#   │   └── generation_status IN STUCK_GENERATION_STATUSES AND async_job_type nil
#   │       AND updated_at < 15min
#   │       └─► Reset → has content? "generated" : "failed"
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
  FAILED_COOLDOWN = 10.minutes

  def detect_and_recover!
    stale_runs = ProcessingRun.running
      .where("started_at < ?", STALE_STARTED_THRESHOLD.ago)
      .where("updated_at < ?", STALE_UPDATED_THRESHOLD.ago)

    results = { runs_recovered: 0, posts_reset: 0, xposts_recovered: 0,
                 orphaned_posts_recovered: 0, nil_async_recovered: 0, posts_retried: 0 }

    # Phase 1: Stale ProcessingRuns
    stale_runs.find_each do |run|
      post_recovered = recover_run!(run)
      results[:runs_recovered] += 1
      results[:posts_reset] += 1 if post_recovered
    end

    # Phase 2: Stuck XPosts at active processing steps with no active job
    results[:xposts_recovered] = recover_stuck_xposts!

    # Phase 3: Stuck Posts in any processing status
    results[:orphaned_posts_recovered] = recover_stuck_posts!

    # Phase 3b: Orphaned posts (processing status + nil async_job = definitively stuck)
    # Faster recovery (15 min) for posts where the job clearly vanished.
    results[:nil_async_recovered] = recover_nil_async_posts!

    # Phase 4: Retry failed posts (picks up newly-failed from phases 2+3+3b)
    retry_results = retry_failed_posts!
    results[:posts_retried] = retry_results[:retried]

    log_results(results) if results.values.any?(&:positive?)
    results
  end

  private

  # Race-tolerant Post update. Cleanup fires on a 15-min cron and competes
  # with PostGenerationService#save_post_robustly! retries on the same row;
  # an unguarded post.update! raises StaleObjectError when generation
  # bumped lock_version mid-cron and aborts the find_each loop. Reload +
  # reapply on stale, retry up to 3 times. The attrs hash is the source of
  # truth (independent of post column state), so reload-then-update is
  # safe — no risk of computing stale values from the post itself.
  def update_post_with_retry!(post, attrs, attempts: 3)
    last_error = nil
    attempts.times do
      post.update!(attrs)
      return true
    rescue ActiveRecord::StaleObjectError => e
      last_error = e
      Rails.logger.warn(
        "[StaleRunCleanupService] StaleObjectError on Post##{post.id} — reloading and retrying"
      )
      post.reload
    end
    raise last_error
  end

  def recover_run!(run)
    run.timeout!(final_step: "stale_cleanup")

    # Bundle fallback: GeneratePostFromBundleJob targets bundle, not post,
    # so run.post is nil. Find the post via content_bundle instead.
    post = run.post || run.content_bundle&.post
    return false unless post

    has_content = post.structured_content.is_a?(Hash) &&
                  post.structured_content["body"].present?
    reset_to = has_content ? "generated" : "failed"

    update_post_with_retry!(post, {
      generation_status: reset_to,
      async_job_type: nil,
      async_job_started_at: nil
    })

    post.enqueue_featured_image_generation if has_content

    Sentry.capture_message(
      "StaleRunCleanupService recovered stuck run",
      level: :warning,
      extra: { run_id: run.id, post_id: post.id, job_type: run.job_type,
               started_at: run.started_at, reset_to: reset_to }
    )
    true
  rescue => e
    Rails.logger.error "[StaleRunCleanupService] recover_run! failed for run #{run.id}: #{e.class}: #{e.message}"
    Sentry.capture_exception(e, extra: { run_id: run.id }) if defined?(Sentry)
    false
  end

  # Phase 2: per-newsroom pipeline rows stuck at active processing steps for > 2 hours.
  # These fell through all safety nets — ProcessJob either crashed (OOM, deploy)
  # or the rescue block failed (DB connection lost during error handling).
  # Resetting to "failed" feeds into retry_failed_posts! on the next cycle.
  # Also repairs orphaned posts: if ProcessJob crashed after creating the post but
  # before updating ingestion.post_id, we find the post via the bundle and re-link it.
  def recover_stuck_xposts!
    stuck_steps = XPost::STUCK_PROCESSING_STEPS
    stuck = XPostIngestion
      .where(processing_step: stuck_steps)
      .where("processing_attempted_at < ?", STUCK_GENERATING_THRESHOLD.ago)
      .includes(:x_post)

    count = 0
    stuck.find_each do |ingestion|
      xpost = ingestion.x_post
      # Find the linked Post — direct FK or via bundle (orphan repair).
      post = if ingestion.post_id.present?
        Post.find_by(id: ingestion.post_id)
      elsif ingestion.content_bundle_id.present?
        ContentBundle.find_by(id: ingestion.content_bundle_id)&.post
      end

      attrs = {
        processing_step: "failed",
        processing_error: "Stuck in #{ingestion.processing_step} — auto-recovered by StaleRunCleanupService"
      }
      attrs[:post_id] = post.id if post && ingestion.post_id != post.id
      ingestion.update!(attrs)

      # Handle the linked post's state.
      if post
        if Post::STUCK_GENERATION_STATUSES.include?(post.generation_status) && post.async_job_started_at.nil?
          update_post_with_retry!(post, { generation_status: "failed", async_job_type: nil })
        elsif %w[generated edited].include?(post.generation_status)
          post.enqueue_featured_image_generation
        end
      end

      Sentry.capture_message(
        "StaleRunCleanupService recovered stuck XPostIngestion",
        level: :warning,
        extra: {
          xpost_id: xpost.id,
          newsroom_id: ingestion.newsroom_id,
          ingestion_id: ingestion.id,
          post_id: post&.id || ingestion.post_id,
          repaired_linkage: post.present? && ingestion.post_id_previously_was.nil?,
          processing_attempted_at: ingestion.processing_attempted_at&.iso8601
        }
      )
      count += 1
    end
    count
  end

  # Phase 3: Posts stuck in any processing status for > 2 hours.
  # Catches both auto-gen posts (GeneratePostFromBundleJob, no async_job_started_at)
  # and admin-triggered posts whose async_job_started_at is also stale (fell through
  # Phase 1 — e.g., ProcessingRun targeted bundle instead of post, or run was never created).
  # The 2-hour threshold is 3x the max generation time (40 min MEGA).
  def recover_stuck_posts!
    stuck = Post.where(generation_status: Post::STUCK_GENERATION_STATUSES)
      .where("updated_at < ?", STUCK_GENERATING_THRESHOLD.ago)
      .where("async_job_started_at IS NULL OR async_job_started_at < ?", STUCK_GENERATING_THRESHOLD.ago)

    count = 0
    stuck.find_each do |post|
      has_content = post.structured_content.is_a?(Hash) &&
                    post.structured_content["body"].present?
      reset_to = has_content ? "generated" : "failed"

      update_post_with_retry!(post, { generation_status: reset_to, async_job_type: nil, async_job_started_at: nil })

      Sentry.capture_message(
        "StaleRunCleanupService recovered orphaned stuck post",
        level: :warning,
        extra: { post_id: post.id, title: post.title&.truncate(80),
                 previous_status: post.generation_status_before_last_save,
                 reset_to: reset_to,
                 updated_at: post.updated_at_before_last_save&.iso8601 }
      )
      count += 1
    end
    count
  end

  # Phase 3b: Posts with a processing generation_status BUT nil async_job_type are
  # definitively orphaned — the job that should be running them is gone. Recover
  # faster (15 min vs 2 hours) since no job will ever clear them.
  ORPHAN_THRESHOLD = 5.minutes

  def recover_nil_async_posts!
    orphaned = Post.where(generation_status: Post::STUCK_GENERATION_STATUSES)
      .where(async_job_type: nil)
      .where("updated_at < ?", ORPHAN_THRESHOLD.ago)

    count = 0
    orphaned.find_each do |post|
      has_content = post.structured_content.is_a?(Hash) &&
                    post.structured_content["body"].present?
      reset_to = has_content ? "generated" : "failed"

      update_post_with_retry!(post, { generation_status: reset_to, async_job_type: nil, async_job_started_at: nil })

      Sentry.capture_message(
        "StaleRunCleanupService recovered orphaned post (nil async_job_type)",
        level: :warning,
        extra: { post_id: post.id, title: post.title&.truncate(80), reset_to: reset_to }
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
    update_post_with_retry!(post, {
      generation_status: "reingesting",
      async_job_type: nil,
      async_job_started_at: nil
    })
    PostReingestJob.perform_later(post.id, thinking_mode: PostReingestJob.thinking_mode_for(post))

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
    parts << "Recovered #{results[:nil_async_recovered]} nil-async orphaned posts" if results[:nil_async_recovered] > 0
    parts << "Retried #{results[:posts_retried]} failed posts" if results[:posts_retried] > 0
    Rails.logger.warn("[StaleRunCleanup] #{parts.join('. ')}")
  end
end
