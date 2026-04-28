# Unified tweet processing pipeline - single idempotent job from XPost to Post
#
# Steps:
#   1. INGEST - Fast DB-only ingestion via ThreadIngestionService
#              Creates ContentSource placeholders (crawl_pending) and tweet_media flags
#              No HTTP calls — threads, quotes, reposts assembled from API data
#   2. PARALLEL I/O - Crawl URLs, process tweet media, transcribe videos, OCR images
#              :crawl handles articles + PDFs + YouTube (with article post-processing)
#              :tweet_media reads from XPost.raw_api_response
#   3. CHECK COMPLETENESS - Verify all work succeeded
#   4. EVALUATE - LLM worthiness check (skipped for pre-2026 corpus mode)
#   4.5. PROMOTE RELATED - Embed worthy bundle, find/promote rejected neighbors
#   5. GENERATE - LLM post generation (skipped for pre-2026 corpus mode)
#   5.5. FEATURED IMAGE - Auto-generate if missing (async via GenerateFeaturedImageJob)
#
# Graceful Degradation:
#   If the job runs longer than OVERALL_TIMEOUT (15 minutes), it will:
#   - Stop processing new work items
#   - Mark the XPost as degraded with reason "timeout"
#   - Still attempt to generate a post with the content gathered so far
#   - Set can_retry=true so user can manually trigger a full re-run later
#
# Usage:
#   ProcessJob.perform_later(xpost.id, xpost.conversation_id || xpost.tweet_id)
#
class ProcessJob < ApplicationJob
  include GracefulShutdown
  include IngestLoggable
  include ProcessingRunnable
  include ParallelContentProcessor

  self.priority = Priority::Pipeline

  # limits_concurrency ensures only one job runs per conversation
  # Pass conversation_id as argument to avoid DB query in lambda
  limits_concurrency to: 1, key: ->(xpost_id, concurrency_key, _opts = {}) {
    "process_tweet_#{concurrency_key}"
  }

  retry_on StandardError, wait: :polynomially_longer, attempts: 5

  # Safety limits for parallel I/O
  MAX_PARALLEL_PASSES = 5      # Prevent infinite loops
  BATCH_SIZE = 15              # Items per parallel batch (prevents OOM/rate limits)
  WORK_ITEM_TIMEOUT = 300      # 5 min timeout per item
  OVERALL_TIMEOUT = 15.minutes # Max time for entire job before graceful degradation

  # Custom exception so inner Timeout::Error (from API clients) doesn't trigger
  # the overall timeout handler. See PostReingestJob::JobTimeout for details.
  class JobTimeout < StandardError; end

  # Only generate posts for content from 2026 onwards
  POST_GENERATION_CUTOFF = Date.new(2026, 1, 1)

  def kill_file_name
    "process_job"
  end

  def proctitle_description
    xpost_id = arguments.first
    "ProcessJob(XPost##{xpost_id})"
  end

  def perform(xpost_id, concurrency_key = nil, options = {})
    @xpost = XPost.find(xpost_id)
    @job_id = job_id  # Solid Queue provides this
    @verbose = options[:verbose] || false
    @force = options[:force] || false  # Admin override: bypass author check
    @options = options
    @degraded_items = { urls: [], media: [], services: [] }
    @job_start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    @current_pass = 0
    @current_batch = 0

    # Per-newsroom pipeline state lives on XPostIngestion. The newsroom is
    # passed by the caller (X ingestion fan-out from Commit 9 lands the
    # explicit kwarg); for now derive from the x_account's first newsroom
    # and fall back to GL. Legacy XPost columns are kept dual-written for
    # admin-view back-compat until a follow-up cleanup commit drops them.
    @newsroom = resolve_newsroom_for_processing(options)
    @ingestion = XPostIngestion.find_or_create_by!(x_post: @xpost, newsroom: @newsroom)

    # Start tracking this job run
    start_processing_run!(target: @xpost)

    ilog "Starting ProcessJob for XPost##{@xpost.id} (#{@xpost.tweet_id})"

    Timeout.timeout(OVERALL_TIMEOUT, JobTimeout) do
      @current_step = :ingest
      with_timing("Step 1: Ingest tweet") { step_1_ingest }

      @current_step = :parallel_io
      with_timing("Step 2: Parallel I/O") { step_2_parallel_io }

      @current_step = :check_complete
      with_timing("Step 3: Check completeness") { step_3_check_complete }

      @current_step = :generate_embedding
      with_timing("Step 3.25: Generate embedding") { step_3_25_generate_embedding }

      @current_step = :dedup
      with_timing("Step 3.5: Dedup check") { step_3_5_dedup }

      @current_step = :evaluate
      with_timing("Step 4: Evaluate worthiness") { step_4_evaluate }

      @current_step = :video_gen
      with_timing("Step 4.1: Auto video gen") { maybe_create_video_gen }

      @current_step = :promote_related
      with_timing("Step 4.5: Promote related bundles") { step_4_5_promote_related }

      @current_step = :generate
      with_timing("Step 5: Generate post") { step_5_generate }
    end

    ilog "ProcessJob complete", metadata: { final_step: @ingestion.processing_step }

    # Mark run as complete
    complete_processing_run!(final_step: @ingestion.processing_step)

  rescue JobTimeout => e
    # Overall timeout - graceful degradation
    handle_overall_timeout(e)

  rescue => e
    # Report to Sentry with full context
    Sentry.capture_exception(e, extra: {
      xpost_id: @xpost&.id,
      tweet_id: @xpost&.tweet_id,
      newsroom_id: @ingestion&.newsroom_id,
      processing_step: @ingestion&.processing_step,
      bundle_id: @ingestion&.content_bundle_id,
      job_id: job_id,
      attempt: executions
    })

    # Log to IngestLog for admin UI visibility
    ilog "ProcessJob failed: #{e.class}: #{e.message}",
         level: :error,
         metadata: { backtrace: e.backtrace.first(10) }

    # Best-effort cleanup. If the DB is down (the same failure that may have
    # caused the original error), fall back to update_columns (skips
    # validations) or swallow the error entirely.
    begin
      @ingestion&.update!(
        processing_step: :failed,
        processing_error: "#{e.class}: #{e.message}".truncate(1000),
        processing_attempted_at: Time.current
      )
    rescue => update_error
      begin
        @ingestion&.update_columns(
          processing_step: "failed",
          processing_error: "#{e.class}: #{e.message} (DB error during cleanup: #{update_error.class})".truncate(1000)
        )
      rescue => columns_error
        Rails.logger.error "[ProcessJob] All cleanup paths failed for XPost##{@xpost&.id}: " \
                           "update! → #{update_error.class}: #{update_error.message}, " \
                           "update_columns → #{columns_error.class}: #{columns_error.message}"
      end
    end

    begin
      fail_processing_run!(error: e, final_step: @current_step.to_s)
    rescue => run_error
      Rails.logger.error "[ProcessJob] Failed to mark processing run: #{run_error.class}: #{run_error.message}"
    end

    raise  # Re-raise for Solid Queue retry

  ensure
    reset_stuck_post!
  end

  private

  # Can this tweet's account generate posts? True if forced by admin,
  # or if the account has can_become_root_content_source enabled.
  def can_generate_post?
    @force || @xpost.x_account&.can_become_root_content_source?
  end

  # Safety net: if the job exits with the post still in a processing status,
  # reset it so the post doesn't stay stuck forever. Handles cases where the
  # normal rescue handlers didn't run (e.g., Timeout::Error swallowed by inner
  # rescue, Thread.kill, etc.). Pattern from GeneratePostFromBundleJob.
  # NOTE: Does NOT run on SIGKILL/OOM — StaleRunCleanupService handles those.
  def reset_stuck_post!
    return unless @ingestion&.content_bundle_id

    post = Post.find_by(content_bundle_id: @ingestion.content_bundle_id)
    return unless post
    return unless Post::STUCK_GENERATION_STATUSES.include?(post.generation_status)
    return if post.async_job_started_at.present? # admin job took over

    has_content = post.structured_content.is_a?(Hash) &&
                  post.structured_content["body"].present?
    reset_to = has_content ? "generated" : "failed"

    post.update_columns(
      generation_status: reset_to,
      async_job_type: nil,
      async_job_started_at: nil
    )
    Rails.logger.warn "[ProcessJob] ensure: reset Post##{post.id} to #{reset_to}"
  rescue => e
    Rails.logger.error "[ProcessJob] ensure: #{e.class}: #{e.message}"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 1: INGEST (recursive via ThreadIngestionService)
  # ═══════════════════════════════════════════════════════════════════════════
  def step_1_ingest
    # Per-newsroom guard: skip only when THIS newsroom's pipeline already
    # ingested. Two newsrooms subscribed to the same X account each get
    # their own ingest pass.
    return if @ingestion.content_source_id.present?
    return if should_stop?  # GracefulShutdown

    update_pipeline_state!(processing_step: :ingesting, processing_attempted_at: Time.current)

    x_account = @xpost.x_account || XAccount.find_by(username: "garrytan")
    service = ThreadIngestionService.new(
      x_account,
      verbose: @verbose,
      processing_run: @processing_run,
      newsroom: @newsroom
    )
    service.ingest_tweet_with_context(@xpost.raw_api_response)

    # Link XPost to created records
    source = service.processed_tweets[@xpost.tweet_id]
    update_pipeline_state!(
      content_source: source,
      content_bundle: service.created_bundle,
      processing_step: :ingested
    )
    @ingestion.update!(bundle_created_at: Time.current) if service.created_bundle

    ilog "Ingested: ContentSource##{source&.id}, ContentBundle##{service.created_bundle&.id}"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 2: PARALLEL I/O (uses shared ParallelContentProcessor module)
  # ═══════════════════════════════════════════════════════════════════════════
  def step_2_parallel_io
    bundle = @ingestion.content_bundle
    return unless bundle

    update_pipeline_state!(processing_step: :parallel_io)

    # Use shared parallel processing from ParallelContentProcessor module
    run_parallel_io(bundle: bundle, overall_timeout: OVERALL_TIMEOUT)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 3: CHECK COMPLETENESS
  # ═══════════════════════════════════════════════════════════════════════════
  def step_3_check_complete
    bundle = @ingestion.content_bundle
    return unless bundle
    return if should_stop?  # GracefulShutdown

    update_pipeline_state!(processing_step: :checking_completeness)

    result = bundle.check_completeness!

    if result[:complete]
      update_pipeline_state!(processing_step: :bundle_ready)
      ilog "Bundle complete"
    else
      all_permanent = result[:issues].all? { |i| i.include?("permanently failed") }
      if all_permanent
        # All failures permanent - proceed anyway (best effort)
        update_pipeline_state!(processing_step: :bundle_ready)
        ilog "Bundle has permanent failures, proceeding anyway", level: :warn,
             metadata: { issues: result[:issues] }
      else
        raise "Bundle incomplete: #{result[:issues].first(2).join('; ')}"
      end
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 3.25: GENERATE EMBEDDING (for dedup cosine similarity)
  # Must run BEFORE dedup so embedding-based candidate search works.
  # Non-fatal: if this fails, dedup falls back to source-overlap only.
  # ═══════════════════════════════════════════════════════════════════════════
  def step_3_25_generate_embedding
    bundle = @ingestion.content_bundle
    return unless bundle
    return if should_stop?
    return if @xpost.garrylist_worthy == false

    unless bundle.embedding.present?
      BundlePromotionEvaluator.generate_embedding!(bundle)
      ilog "Generated embedding for dedup"
    end
  rescue => e
    ilog "Embedding generation failed (non-fatal): #{e.class}: #{e.message}", level: :warn
    Sentry.capture_exception(e, extra: { bundle_id: bundle.id })
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 3.5: DEDUP CHECK
  # If this bundle duplicates an existing one, merge or flag it.
  # On :merged, sets xpost.processing_step to :merged — steps 4-5 guard on this.
  # On :flagged, pipeline continues normally (new bundle gets its own post).
  # ═══════════════════════════════════════════════════════════════════════════
  def step_3_5_dedup
    bundle = @ingestion.content_bundle
    return unless bundle
    return if should_stop?

    result = BundleDedupService.new(bundle, xpost: @xpost, job_id: @job_id).check!

    case result.action
    when :merged
      update_pipeline_state!(processing_step: :merged)
      ilog "Dedup: merged into ContentBundle##{result.target_bundle.id}. Skipping remaining steps."
    when :flagged
      ilog "Dedup: flagged as merge candidate for ContentBundle##{result.target_bundle.id}"
    when :no_match, :skip
      ilog "Dedup: #{result.reason}"
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 4: EVALUATE WORTHINESS (skipped for corpus mode)
  # ═══════════════════════════════════════════════════════════════════════════
  def step_4_evaluate
    bundle = @ingestion.content_bundle
    return unless bundle
    return if @ingestion.step_merged?  # Dedup: bundle was merged
    return if should_stop?  # GracefulShutdown

    # CORPUS MODE: Skip evaluation for pre-2026 tweets
    if @xpost.tweeted_at.to_date < POST_GENERATION_CUTOFF
      update_pipeline_state!(processing_step: :corpus_only)
      ilog "Pre-#{POST_GENERATION_CUTOFF.year} tweet - corpus mode (skipping post generation)"
      return
    end

    # Skip if not from a root-eligible account (only their tweets become posts automatically)
    # BUT allow if force=true (admin override via "Process" button)
    unless can_generate_post?
      update_pipeline_state!(processing_step: :skipped)
      ilog "Non-root-eligible tweet - skipping (use force=true to override)"
      return
    end

    # Skip if already evaluated
    return if bundle.worthiness_evaluated_at.present?

    update_pipeline_state!(processing_step: :evaluating)
    is_worthy = PostWorthinessEvaluator.new(bundle).evaluate!
    update_pipeline_state!(processing_step: is_worthy ? :worthy : :not_worthy)
    ilog "Worthiness: #{is_worthy ? 'worthy' : 'not worthy'}"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 4.1: AUTO VIDEO GEN
  # If this is a worthy @garrytan tweet with video media, auto-create a VideoGen.
  # The VideoGen pipeline reuses already-downloaded and transcribed media.
  # ═══════════════════════════════════════════════════════════════════════════
  def maybe_create_video_gen
    bundle = @ingestion.content_bundle
    return unless bundle
    return if @ingestion.step_merged?  # Dedup: bundle was merged
    return unless FeatureFlag.enabled?(:auto_video_gen)
    return unless bundle.post_worthy?
    return unless @xpost.author_username == "garrytan"
    return if VideoGen.exists?(x_post_id: @xpost.id)

    # Find video ContentMedia attached to this bundle's sources
    source_ids = bundle.content_sources.pluck(:id)
    video_media = ContentMedia.where(content_source_id: source_ids, media_type: :video)
                              .where.not(processing_status: :error)
                              .to_a
    return if video_media.empty?

    # Find Garry's User record for created_by
    garry_account = XAccount.garry_account
    garry_user = garry_account&.writer
    return unless garry_user

    begin
      video_gen = VideoGen.create!(
        instructions: @xpost.text.to_s.presence || "Auto-generated from tweet #{@xpost.tweet_id}",
        created_by: garry_user,
        x_post_id: @xpost.id,
        status: "processing_urls"  # Skip step_1 — input sources already exist
      )
    rescue ActiveRecord::RecordNotUnique
      # Unique index on x_post_id — concurrent ProcessJob already created one
      ilog "VideoGen already exists for x_post #{@xpost.id} (concurrent create), skipping"
      return
    end

    # Link existing video media as inputs (skip re-download)
    video_media.each do |media|
      VideoGenSource.create!(video_gen: video_gen, content_media: media, role: "input")
    end

    VideoGenProcessJob.perform_later(video_gen.id)
    ilog "Auto-created VideoGen ##{video_gen.id} with #{video_media.size} video(s) from tweet",
         metadata: { video_gen_id: video_gen.id, media_ids: video_media.map(&:id) }
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 4.5: PROMOTE RELATED BUNDLES
  # If this bundle is newly worthy, embed it and find rejected neighbors
  # that might deserve their own posts now that we have related content.
  # ═══════════════════════════════════════════════════════════════════════════
  def step_4_5_promote_related
    bundle = @ingestion.content_bundle
    return unless bundle
    return if @ingestion.step_merged?  # Dedup: bundle was merged
    return unless bundle.post_worthy?
    return if should_stop?

    # Generate topic summary + embedding if missing
    unless bundle.embedding.present?
      BundlePromotionEvaluator.generate_embedding!(bundle)
      ilog "Generated embedding for bundle"
    end

    # Find and promote related rejected bundles
    evaluator = BundlePromotionEvaluator.new(bundle)
    promoted = evaluator.evaluate!

    if promoted.any?
      ilog "Promoted #{promoted.size} related bundle(s): #{promoted.map { |b| "ContentBundle##{b.id}" }.join(', ')}"

      # Queue ProcessJob for each promoted bundle's XPost
      promoted.each do |promoted_bundle|
        xpost = promoted_bundle.root_content_source&.x_post
        if xpost
          ProcessJob.perform_later(xpost.id, xpost.conversation_id || xpost.tweet_id)
          ilog "Queued ProcessJob for promoted XPost##{xpost.id}"
        end
      end
    else
      ilog "No related bundles to promote"
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 5: GENERATE POST (skipped for corpus mode and non-worthy)
  # IMPORTANT: Must always update processing_step to avoid limbo state
  # ═══════════════════════════════════════════════════════════════════════════
  def step_5_generate
    bundle = @ingestion.content_bundle
    return unless bundle
    return if @ingestion.step_merged?       # Dedup: bundle was merged
    return if @ingestion.step_corpus_only?  # Skip for corpus mode
    return if @ingestion.step_skipped?      # Skip for non-Garry
    return if should_stop?              # GracefulShutdown

    # Handle not-worthy bundles - don't leave in limbo
    unless bundle.post_worthy?
      update_pipeline_state!(processing_step: :not_worthy) unless @ingestion.step_not_worthy?
      return
    end

    # Handle already-generated posts (idempotent)
    if bundle.post.present?
      post = bundle.post
      if post.generation_status_generated? || post.generation_status_edited?
        # Success states - mark complete and ensure featured image generation ran
        update_pipeline_state!(processing_step: :complete, post_id: post.id, post_generated_at: Time.current)
        ilog "Post already exists: Post##{post.id}"
        post.enqueue_featured_image_generation
        return
      elsif post.generation_status_failed?
        # Failed state - look up actual error for xpost record, then return.
        # Do NOT re-raise: xpost is already updated here, and re-raising causes
        # the rescue block to overwrite with cascading "ProcessJob failed: ProcessJob failed: ..."
        # wrapping. Auto-retry of failed posts is handled by StaleRunCleanupService.
        actual_error = find_previous_error_for_post(post) || "Post generation previously failed (no details available)"
        update_pipeline_state!(processing_step: :failed, processing_error: actual_error, post_id: post.id)
        ilog "Post exists but generation failed: Post##{post.id} - #{actual_error}", level: :warn
        return
      elsif post.generation_status_manual?
        # Manual posts have user_prompt - continue to generation (don't skip)
        ilog "Manual post exists, continuing to generation: Post##{post.id}"
      else
        # Stale generating/reingesting state - reset status and regenerate into same post
        ilog "Resetting stale post with generation_status=#{post.generation_status}: Post##{post.id}", level: :warn
        post.update!(generation_status: :generating)
      end
    end

    update_pipeline_state!(processing_step: :generating)
    post = PostGenerationService.new(bundle, processing_run: @processing_run).generate!

    if post&.generation_status_generated? || post&.generation_status_edited?
      update_pipeline_state!(
        processing_step: :complete,
        post_id: post.id,
        post_generated_at: Time.current
      )
      account_name = @xpost.x_account&.username || "unknown"
      ilog "Generated Post##{post.id}: #{post.title.truncate(50)} (source: @#{account_name}, cost: $#{post.cached_cost_cents.to_f / 100})"
      bundle.embed_from_post!

      post.enqueue_featured_image_generation

      # Backfill post_id on any auto-created VideoGen for this x_post
      if @xpost.id.present?
        VideoGen.where(x_post_id: @xpost.id, post_id: nil).update_all(post_id: post.id)
      end
    elsif post&.generation_status_failed?
      # Generation just failed — look up actual error for xpost record, then return.
      # Do NOT re-raise: PostGenerationService already exhausted its retries, and
      # re-raising causes cascading "ProcessJob failed: ..." wrapping in the rescue block.
      # Auto-retry of failed posts is handled by StaleRunCleanupService.
      actual_error = find_previous_error_for_post(post) || "Post generation failed (no details available)"
      update_pipeline_state!(processing_step: :failed, processing_error: actual_error, post_id: post.id)
      ilog "Post generation failed: Post##{post.id} - #{actual_error}", level: :error
      nil
    else
      update_pipeline_state!(processing_step: :not_worthy)
      ilog "Post generation returned nil (likely pre-cutoff date)"
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # GRACEFUL DEGRADATION: Handle overall job timeout
  # Instead of failing completely, try to generate a post with partial content
  # ═══════════════════════════════════════════════════════════════════════════
  def handle_overall_timeout(error)
    elapsed_seconds = (Process.clock_gettime(Process::CLOCK_MONOTONIC) - @job_start_time).round(1)

    ilog "Overall timeout after #{elapsed_seconds}s - attempting graceful degradation",
         level: :warn,
         metadata: { step: @current_step, elapsed_seconds: elapsed_seconds }

    Sentry.capture_message(
      "ProcessJob hit OVERALL_TIMEOUT (graceful degradation)",
      level: :warning,
      extra: {
        xpost_id: @xpost&.id,
        tweet_id: @xpost&.tweet_id,
        processing_step: @current_step,
        elapsed_seconds: elapsed_seconds,
        degraded_items: @degraded_items
      }
    )

    # Collect info about what didn't complete
    collect_degradation_details

    # Mark XPost as degraded but not failed
    update_pipeline_state!(
      degraded_reason: "timeout",
      degraded_details: @degraded_items,
      can_retry: true,
      processing_attempted_at: Time.current
    )

    # Mark run as timed out (degraded)
    timeout_processing_run!(final_step: @current_step.to_s)

    # If we have a bundle, try to generate anyway with whatever content we have
    if @ingestion.content_bundle.present?
      ilog "Attempting post generation with partial content"
      begin
        attempt_degraded_generation
      rescue => gen_error
        ilog "Degraded generation failed: #{gen_error.message}", level: :warn
        update_pipeline_state!(
          processing_step: :failed,
          processing_error: "Timeout + generation failed: #{gen_error.message}"
        )
      end
    else
      # No bundle at all - timeout happened during ingestion
      update_pipeline_state!(
        processing_step: :failed,
        processing_error: "Timeout during ingestion - no content available"
      )
    end
  end

  def collect_degradation_details
    return unless @ingestion.content_bundle.present?

    bundle = @ingestion.content_bundle
    source_ids = bundle.content_sources.pluck(:id)

    # Collect failed/pending URLs
    bundle.content_sources
      .where(source_type: %w[article pdf_document youtube_video])
      .where.not(crawl_status: "complete")
      .find_each do |source|
        @degraded_items[:urls] << {
          url: source.source_url,
          type: source.source_type,
          status: source.crawl_status,
          error: source.last_error
        }
      end

    # Collect failed/pending media
    ContentMedia.joins(:content_source)
      .where(content_sources: { id: source_ids })
      .where(ocr_completed_at: nil)
      .find_each do |media|
        @degraded_items[:media] << {
          id: media.id,
          type: media.media_type,
          status: media.processing_status,
          error: media.last_error
        }
      end
  end

  def attempt_degraded_generation
    bundle = @ingestion.content_bundle

    # Skip corpus mode
    if @xpost.tweeted_at.to_date < POST_GENERATION_CUTOFF
      update_pipeline_state!(processing_step: :corpus_only)
      ilog "Pre-#{POST_GENERATION_CUTOFF.year} tweet - corpus mode (degraded)"
      return
    end

    # Skip non-root-eligible accounts (unless force=true)
    unless can_generate_post?
      update_pipeline_state!(processing_step: :skipped)
      ilog "Non-root-eligible tweet - skipping (degraded)"
      return
    end

    # Evaluate if not done
    unless bundle.worthiness_evaluated_at.present?
      is_worthy = PostWorthinessEvaluator.new(bundle).evaluate!
      unless is_worthy
        update_pipeline_state!(processing_step: :not_worthy)
        ilog "Not worthy (degraded evaluation)"
        return
      end
    end

    return unless bundle.post_worthy?

    # Already has a post?
    if bundle.post.present?
      post = bundle.post
      if post.generation_status_generated? || post.generation_status_edited?
        update_pipeline_state!(processing_step: :complete, post_id: post.id, post_generated_at: Time.current)
        ilog "Post already exists (degraded): Post##{post.id}"
        return
      elsif post.generation_status_failed?
        actual_error = find_previous_error_for_post(post) || "Post generation previously failed (no details available)"
        update_pipeline_state!(processing_step: :failed, processing_error: actual_error, post_id: post.id)
        ilog "Post exists but generation failed (degraded): Post##{post.id} - #{actual_error}", level: :warn
        return
      end
      # For other states (generating, reingesting, manual), continue to regeneration
    end

    # Generate with partial content
    update_pipeline_state!(processing_step: :generating)
    post = PostGenerationService.new(bundle, processing_run: @processing_run).generate!

    if post&.generation_status_generated? || post&.generation_status_edited?
      update_pipeline_state!(
        processing_step: :complete,
        post_id: post.id,
        post_generated_at: Time.current
      )
      ilog "Generated degraded Post##{post.id}: #{post.title.truncate(50)}"
      bundle.embed_from_post!

      post.enqueue_featured_image_generation
    elsif post&.generation_status_failed?
      actual_error = find_previous_error_for_post(post) || "Post generation failed (no details available)"
      update_pipeline_state!(processing_step: :failed, processing_error: actual_error, post_id: post.id)
      ilog "Degraded generation failed: Post##{post.id} - #{actual_error}", level: :error
    else
      update_pipeline_state!(processing_step: :not_worthy)
      ilog "Degraded generation returned nil"
    end
  end

  # Look up actual error message from IngestLog for a failed post
  # This provides useful context instead of "Post generation previously failed"
  def find_previous_error_for_post(post)
    return nil unless @xpost

    # First check IngestLog for errors related to this XPost
    error_log = IngestLog.where(x_post_id: @xpost.id, level: "error")
                         .order(created_at: :desc)
                         .first

    if error_log&.message.present?
      # Extract the useful part of the error message
      return error_log.message.truncate(500)
    end

    # Fallback: check previous ProcessingRuns for this XPost
    prev_run = ProcessingRun.where(x_post_id: @xpost.id)
                            .where.not(error_message: nil)
                            .where.not(error_message: "Post generation previously failed")
                            .order(created_at: :desc)
                            .first

    prev_run&.error_message
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Per-newsroom pipeline state (Commit 8 / Code C)
  # ═══════════════════════════════════════════════════════════════════════════

  # Resolve the newsroom this run targets. Per-newsroom independent pipelines
  # mean the same XPost can be processed once per subscribed newsroom, each
  # writing into its own XPostIngestion row.
  #
  # Resolution order:
  #   1. options[:newsroom_id] (explicit caller — XIngestionJob fan-out, Commit 9)
  #   2. options[:newsroom] (object form, mostly for tests)
  #   3. The first newsroom subscribed to @xpost.x_account (fallback during
  #      transition; will become required-explicit after Commit 9)
  #   4. Newsroom.default (GL) — legacy single-newsroom path
  def resolve_newsroom_for_processing(options)
    return Newsroom.find(options[:newsroom_id]) if options[:newsroom_id]
    return options[:newsroom] if options[:newsroom].is_a?(Newsroom)

    if @xpost.x_account_id.present?
      subscribed = @xpost.x_account.newsrooms.first
      return subscribed if subscribed
    end

    Newsroom.default
  end

  # Per-newsroom pipeline state writes go to XPostIngestion only. The legacy
  # XPost columns (processing_step, content_bundle_id, content_source_id,
  # post_id) are dead — they collapse to a single value per tweet but the
  # pipeline now runs once per (xpost, newsroom). Admin views read from
  # XPostIngestion (Newsroom.default-scoped during the GL-only-admin
  # transition).
  def update_pipeline_state!(attrs)
    ingestion_attrs = attrs.each_with_object({}) do |(key, value), out|
      case key
      when :content_bundle
        out[:content_bundle_id] = value&.id
      when :content_source
        out[:content_source_id] = value&.id
      else
        out[key] = value if XPOST_INGESTION_COLUMNS.include?(key)
      end
    end
    @ingestion.update!(ingestion_attrs) if ingestion_attrs.any?
    # XPostIngestion#after_save mirrors GL ingestion state back to XPost
    # legacy columns — see app/models/x_post_ingestion.rb.
  end

  # Columns mirrored on XPostIngestion (the per-newsroom pipeline row).
  XPOST_INGESTION_COLUMNS = %i[
    processing_step processing_error processing_attempted_at
    bundle_created_at post_generated_at
    can_retry degraded_reason degraded_details
    content_source_id content_bundle_id post_id
  ].freeze
end
