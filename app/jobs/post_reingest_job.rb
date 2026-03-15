# Re-ingests a Post's content bundle with parallel I/O processing
#
# Steps:
#   1. PROCESS PENDING - Create ContentSources from URLs in user_prompt
#   2. DISCOVER - Find new thread items, quotes from X API
#   3. PARALLEL I/O - Crawl URLs, OCR images, transcribe videos in parallel
#   4. REGENERATE - Regenerate post content (Research → Write → Source Audit)
#
# Supports chaining: when chain_next: :mega, after reingest completes
# it enqueues a PostRegenerationJob with synthesis: true (MEGA).
# This creates the LFG→MEGA two-pass workflow:
#
#   Part A (Reingest + LFG)              Part B (MEGA Regen)
#   ┌──────────────────────────┐        ┌─────────────────────┐
#   │ URLs → Discover → Fetch →│  ──→   │ Compare → Research → │
#   │ Research → Write → Audit │  new   │ Write → Source Audit │
#   └──────────────────────────┘  job   └─────────────────────┘
#
# Uses the same parallel I/O architecture as ProcessJob:
#   - Concurrent::Promises for parallel execution
#   - Per-item timeout (5 minutes)
#   - ProcessingOutcome tracking for observability
#   - SYNCHRONOUS_MODE=true for debugging
#
# Usage:
#   PostReingestJob.perform_later(post.id)
#   PostReingestJob.perform_later(post.id, thinking_mode: "max_thinking", chain_next: :mega)
#
class PostReingestJob < ApplicationJob
  include AsyncStateSafetyNet
  include AutoFactCheckable
  include GracefulShutdown
  include ProcessingRunnable
  include ParallelContentProcessor
  include VerboseLogging

  queue_as :high
  limits_concurrency to: 1, key: ->(post_id, **) { "post_generation_#{post_id}" }, group: "PostContentJob"

  STANDARD_TIMEOUT = 10.minutes
  MAX_THINKING_TIMEOUT = 30.minutes
  SYNTHESIS_TIMEOUT = 40.minutes

  # Custom exception so the outer Timeout.timeout doesn't catch inner Timeout::Error
  # from API clients (Net::HTTP, Faraday, etc.). Without this, an API-level timeout
  # (e.g. 30s) triggers the overall timeout handler prematurely.
  class JobTimeout < StandardError; end

  def kill_file_name
    "post_reingest"
  end

  def proctitle_description
    post_id = arguments.first
    "PostReingestJob(Post##{post_id})"
  end

  def perform(post_id, thinking_mode: "standard", synthesis: false, chain_next: nil, skip_discovery: false, revise: false)
    @thinking_mode = thinking_mode.to_sym
    @synthesis = ActiveModel::Type::Boolean.new.cast(synthesis)
    @chain_next = chain_next&.to_sym
    @skip_discovery = ActiveModel::Type::Boolean.new.cast(skip_discovery)
    @post = Post.find(post_id)

    raise ArgumentError, "Revise tier is not supported for reingest jobs — use PostRegenerationJob" if revise
    @bundle = @post.content_bundle
    @original_status = @post.status  # Preserve original status to restore after reingest
    @verbose = true
    @degraded_items = { urls: [], media: [], services: [] }
    @job_start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    @current_pass = 0
    @current_batch = 0

    enable_verbose_logging!

    # Set up per-job file logging
    setup_file_logging(Rails.root.join("log/parallel_io/post_#{post_id}.log"))

    unless @bundle
      log "Post ##{post_id} has no content bundle - cannot reingest"
      @post.update!(generation_status: "failed")
      return
    end

    # Start tracking this job run
    start_processing_run!(target: @post, content_bundle: @bundle,
                          metadata: { thinking_mode: @thinking_mode.to_s, synthesis: @synthesis,
                                      chain_next: @chain_next.to_s.presence }.compact)

    log "Starting PostReingestJob for Post##{@post.id}: #{@post.title.truncate(50)} (thinking_mode: #{@thinking_mode}, synthesis: #{@synthesis})"
    log "  Bundle: ##{@bundle.id} (#{@bundle.content_sources.count} sources)"
    log "  Original status: #{@original_status} (will be restored)"
    log "  Log file: #{log_file_path}"

    @post.update!(generation_status: "reingesting")

    timeout = @synthesis ? SYNTHESIS_TIMEOUT :
              @thinking_mode == :max_thinking ? MAX_THINKING_TIMEOUT : STANDARD_TIMEOUT
    @soft_deadline = Time.current + timeout - 30.seconds  # Cooperative check fires before hard timeout
    Timeout.timeout(timeout, JobTimeout) do
      @current_step = :process_pending
      @post.update!(generation_status: "step_1_urls")
      with_timing("Step 1: Process pending URLs") { step_1_process_pending }

      @current_step = :discover
      @post.update!(generation_status: "step_2_discovery")
      with_timing("Step 2: Discover missing content") { step_2_discover }

      @current_step = :parallel_io
      @post.update!(generation_status: "step_3_parallel_io")
      step_3_parallel_io  # Uses ParallelContentProcessor

      @current_step = :regenerate
      @post.update!(generation_status: "step_4_generation")
      with_timing("Step 4: Regenerate post") { step_4_regenerate }
    end

    log "PostReingestJob complete for Post##{@post.id}"
    log "  Restoring status: #{@original_status}"
    @post.update!(generation_status: "generated", status: @original_status,
                   async_job_type: nil, async_job_started_at: nil)
    @bundle.embed_from_post!

    @post.reload
    @post.enqueue_featured_image_generation

    # Mark run as complete
    complete_processing_run!(final_step: "complete")

    # Chain: enqueue Part B (MEGA) after Part A reingest succeeds
    enqueue_chain_part_b! if @chain_next == :mega

    # Auto fact-check after final reingest (skip Part A of LFG→MEGA chain)
    enqueue_auto_fact_check! unless @chain_next == :mega

  rescue PostGenerationCore::DeadlineExceeded => e
    handle_overall_timeout(e)

  rescue JobTimeout => e
    handle_overall_timeout(e)

  rescue => e
    log "PostReingestJob failed: #{e.class}: #{e.message}"
    log e.backtrace.first(10).join("\n")

    Sentry.capture_exception(e, extra: {
      post_id: @post&.id,
      bundle_id: @bundle&.id,
      job_id: job_id,
      step: @current_step
    })

    @post&.update!(generation_status: "failed")
    fail_processing_run!(error: e, final_step: @current_step.to_s)

    raise  # Re-raise for Solid Queue retry

  ensure
    teardown_file_logging
  end

  private

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 1: PROCESS PENDING URLs from user_prompt
  # Creates ContentSources with pending status - actual crawling happens in step 3
  # ═══════════════════════════════════════════════════════════════════════════
  def step_1_process_pending
    return if should_stop?

    log "Processing URLs from user_prompt..."
    PostContentAdderService.new(@post, verbose: true).process_pending!
    log "  Done"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 2: DISCOVER missing content (thread items, quotes)
  # Uses X API to find new replies, quoted tweets, etc.
  # ═══════════════════════════════════════════════════════════════════════════
  def step_2_discover
    return if should_stop?

    root_source = @bundle.root_content_source
    unless root_source&.source_type == "tweet"
      log "Root source is not a tweet - skipping discovery"
      return
    end

    log "Discovering missing content..."
    stats = ContentDiscoveryService.new(@bundle, verbose: true).discover!
    log "  Found: #{stats[:added_tweets]} tweets, #{stats[:added_thread_items]} thread items, #{stats[:added_articles]} articles"

    if stats[:errors].any?
      log "  Errors: #{stats[:errors].join(', ')}"
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 3: PARALLEL I/O (uses shared ParallelContentProcessor module)
  # Crawls URLs, OCRs images, transcribes videos in parallel
  # ═══════════════════════════════════════════════════════════════════════════
  def step_3_parallel_io
    return if should_stop?

    log "Starting parallel I/O..."
    run_parallel_io(bundle: @bundle, overall_timeout: STANDARD_TIMEOUT)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 4: REGENERATE post content
  # ═══════════════════════════════════════════════════════════════════════════
  def step_4_regenerate
    return if should_stop?

    log "Clearing bundle context cache..."
    @bundle.update!(
      formatted_context: nil,
      context_generated_at: nil
    )

    # MEGA ULTRA LFG: compare versions before regenerating
    comparison = nil
    if @synthesis
      @post.update_column(:generation_status, "comparing_versions")
      log "Running PostVersionComparator..."
      comparison = PostVersionComparator.new(@post, processing_run: @processing_run).compare!
      log "Version comparison complete"
    end

    log "Regenerating post content..."
    PostRegenerationService.new(
      @post,
      processing_run: @processing_run,
      thinking_mode: @thinking_mode,
      snapshot_trigger: "reingest",
      synthesis_context: comparison,
      preserve_async_fields: @chain_next.present?,
      skip_discovery: @skip_discovery,
      deadline: @soft_deadline
    ).regenerate!
    log "  Done"
  end

  # Enqueue Part B of an LFG→MEGA chain. Part A (reingest) just completed;
  # now kick off a MEGA regeneration (with version synthesis) as a new job.
  # If enqueue fails, leave the post with Part A's content as a successful generation.
  def enqueue_chain_part_b!
    part_b_type = @post.async_job_type&.sub(/_a\z/, "_b") || "lfg_mega_reingest_b"

    log "Chaining to Part B (MEGA) for Post##{@post.id} (async_job_type: #{part_b_type})"
    @post.update!(
      async_job_type: part_b_type,
      async_job_started_at: Time.current,
      generation_status: "generating"
    )
    PostRegenerationJob.perform_later(@post.id, thinking_mode: "max_thinking", synthesis: true, skip_discovery: @skip_discovery)
  rescue => e
    Rails.logger.error("[PostReingestJob] Failed to enqueue Part B for Post##{@post&.id}: #{e.class}: #{e.message}")
    @post&.update!(async_job_type: nil, async_job_started_at: nil)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # GRACEFUL DEGRADATION
  # ═══════════════════════════════════════════════════════════════════════════
  def handle_overall_timeout(error)
    elapsed_seconds = (Process.clock_gettime(Process::CLOCK_MONOTONIC) - @job_start_time).round(1)

    log "Overall timeout after #{elapsed_seconds}s - attempting graceful degradation"

    level = @thinking_mode == :max_thinking ? :error : :warning
    Sentry.capture_message(
      "PostReingestJob hit timeout (#{@thinking_mode})",
      level: level,
      extra: {
        post_id: @post&.id,
        bundle_id: @bundle&.id,
        step: @current_step,
        elapsed_seconds: elapsed_seconds,
        degraded_items: @degraded_items,
        thinking_mode: @thinking_mode.to_s
      }
    )

    # Mark run as timed out
    timeout_processing_run!(final_step: @current_step.to_s)

    # Try to regenerate with whatever content we have
    begin
      log "Attempting regeneration with partial content..."
      @bundle.update!(formatted_context: nil, context_generated_at: nil)
      PostRegenerationService.new(@post).regenerate!
      @post.update!(generation_status: "generated")
      @bundle.embed_from_post!
      log "  Degraded regeneration succeeded"

      @post.enqueue_featured_image_generation
    rescue => gen_error
      log "  Degraded regeneration failed: #{gen_error.message}"
      @post.update!(generation_status: "failed")
    end
  end

  # Infer the thinking_mode that was used for a post's most recent successful generation.
  # Used by retry/reingest call sites to preserve quality tier (QUICK vs LFG vs MEGA).
  def self.thinking_mode_for(post)
    run = post.processing_runs
      .where(status: "complete")
      .where(job_type: %w[PostRegenerationJob PostReingestJob])
      .order(completed_at: :desc)
      .first
    run&.metadata&.dig("thinking_mode") || "standard"
  end

  # Timing wrapper for logging
  def with_timing(label)
    start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    log "#{label}..."
    yield
    elapsed = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start) * 1000).round(1)
    log "  Completed in #{elapsed}ms"
  end
end
