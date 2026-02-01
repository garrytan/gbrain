# Unified tweet processing pipeline - single idempotent job from XPost to Post
#
# Steps:
#   1. INGEST - Recursive ingestion via ThreadIngestionService (threads, quotes, reposts)
#   2. PARALLEL I/O - URLs + videos + images in parallel batches
#   3. CHECK COMPLETENESS - Verify all work succeeded
#   4. EVALUATE - LLM worthiness check (skipped for pre-2026 corpus mode)
#   5. GENERATE - LLM post generation (skipped for pre-2026 corpus mode)
#
# Graceful Degradation:
#   If the job runs longer than OVERALL_TIMEOUT (10 minutes), it will:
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

  queue_as :low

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
  OVERALL_TIMEOUT = 10.minutes # Max time for entire job before graceful degradation

  # Only generate posts for content from 2026 onwards
  POST_GENERATION_CUTOFF = Date.new(2026, 1, 1)

  def kill_file_name
    "process_job"
  end

  def perform(xpost_id, concurrency_key = nil, options = {})
    @xpost = XPost.find(xpost_id)
    @job_id = job_id  # Solid Queue provides this
    @verbose = options[:verbose] || false
    @options = options
    @degraded_items = { urls: [], media: [], services: [] }
    @job_start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    @current_pass = 0
    @current_batch = 0

    # Start tracking this job run
    @processing_run = ProcessingRun.start!(
      job_id: @job_id,
      x_post: @xpost,
      content_bundle: @xpost.content_bundle
    )

    ilog "Starting ProcessJob for XPost##{@xpost.id} (#{@xpost.tweet_id})"

    Timeout.timeout(OVERALL_TIMEOUT) do
      @current_step = :ingest
      with_timing("Step 1: Ingest tweet") { step_1_ingest }

      @current_step = :parallel_io
      step_2_parallel_io  # Has its own detailed logging

      @current_step = :check_complete
      with_timing("Step 3: Check completeness") { step_3_check_complete }

      @current_step = :evaluate
      with_timing("Step 4: Evaluate worthiness") { step_4_evaluate }

      @current_step = :generate
      with_timing("Step 5: Generate post") { step_5_generate }
    end

    ilog "ProcessJob complete", metadata: { final_step: @xpost.processing_step }

    # Mark run as complete
    @processing_run&.complete!(final_step: @xpost.processing_step)

  rescue Timeout::Error => e
    # Overall timeout - graceful degradation
    handle_overall_timeout(e)

  rescue => e
    # Report to Sentry with full context
    Sentry.capture_exception(e, extra: {
      xpost_id: @xpost&.id,
      tweet_id: @xpost&.tweet_id,
      processing_step: @xpost&.processing_step,
      bundle_id: @xpost&.content_bundle_id,
      job_id: job_id,
      attempt: executions
    })

    # Log to IngestLog for admin UI visibility
    ilog "ProcessJob failed: #{e.class}: #{e.message}",
         level: :error,
         metadata: { backtrace: e.backtrace.first(10) }

    @xpost&.update!(
      processing_step: :failed,
      processing_error: "#{e.class}: #{e.message}",
      processing_attempted_at: Time.current
    )

    # Mark run as failed
    @processing_run&.fail!(error: e, final_step: @current_step.to_s)

    raise  # Re-raise for Solid Queue retry
  end

  private

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 1: INGEST (recursive via ThreadIngestionService)
  # ═══════════════════════════════════════════════════════════════════════════
  def step_1_ingest
    return if @xpost.content_source_id.present?  # Already ingested
    return if should_stop?  # GracefulShutdown

    @xpost.update!(processing_step: :ingesting, processing_attempted_at: Time.current)

    x_account = @xpost.x_account || XAccount.find_by(username: "garrytan")
    service = ThreadIngestionService.new(x_account, verbose: @verbose)
    service.ingest_tweet_with_context(@xpost.raw_api_response)

    # Link XPost to created records
    source = service.processed_tweets[@xpost.tweet_id]
    @xpost.update!(
      content_source: source,
      content_bundle: service.created_bundle,
      processing_step: :ingested
    )

    ilog "Ingested: ContentSource##{source&.id}, ContentBundle##{service.created_bundle&.id}"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 2: PARALLEL I/O (loop until no new work, with safety limits)
  # Crawling URLs can discover more videos/PDFs → loop until stable
  # ═══════════════════════════════════════════════════════════════════════════
  def step_2_parallel_io
    bundle = @xpost.content_bundle
    return unless bundle

    @xpost.update!(processing_step: :parallel_io)

    pass = 0
    loop do
      pass += 1

      # Safety: prevent infinite loops if errors don't increment error_count
      if pass > MAX_PARALLEL_PASSES
        ilog "Hit max passes (#{MAX_PARALLEL_PASSES}), stopping", level: :warn
        Sentry.capture_message(
          "ProcessJob hit MAX_PARALLEL_PASSES limit",
          level: :warning,
          extra: {
            xpost_id: @xpost.id,
            tweet_id: @xpost.tweet_id,
            passes: pass
          }
        )
        break
      end

      return if should_stop?  # GracefulShutdown check

      pending_work = collect_all_pending_work(bundle)
      break if pending_work.empty?

      @current_pass = pass
      ilog "Pass #{pass}: #{pending_work.size} items"

      # Process in batches to prevent OOM and API rate limits
      batch_num = 0
      pending_work.each_slice(BATCH_SIZE) do |batch|
        batch_num += 1
        @current_batch = batch_num
        futures = batch.map do |work|
          Concurrent::Promises.future do
            # CRITICAL: Check out DB connection for this thread
            ActiveRecord::Base.connection_pool.with_connection do
              process_with_timeout(work)
            end
          rescue => e
            # Catch errors that escape process_with_timeout
            Sentry.capture_exception(e, level: :warning, extra: {
              work_type: work[:type],
              record_id: work[:record]&.id,
              xpost_id: @xpost&.id,
              thread_id: Thread.current.object_id
            })
          end
        end

        # Wait for batch to complete
        Concurrent::Promises.zip(*futures).wait!
      end

      # Reload bundle to pick up newly created records
      bundle.reload
    end

    ilog "Parallel I/O complete after #{pass} passes"
  end

  def collect_all_pending_work(bundle)
    work = []
    max_retries = AppConstants.max_retry_count
    source_ids = bundle.content_sources.pluck(:id)

    # ─────────────────────────────────────────────────────────
    # 1. URLs needing crawl (articles, PDFs)
    # ─────────────────────────────────────────────────────────
    bundle.content_sources
      .where(source_type: %w[article pdf_document])
      .where(crawl_status: %w[pending crawl_pending crawl_error])
      .where("error_count < ?", max_retries)
      .find_each { |s| work << { type: :crawl, record: s } }

    # ─────────────────────────────────────────────────────────
    # 2. YouTube videos needing transcript (Supadata API)
    # ─────────────────────────────────────────────────────────
    bundle.content_sources
      .where(source_type: "youtube_video")
      .where(crawl_status: %w[pending crawl_pending crawl_error])
      .where("error_count < ?", max_retries)
      .find_each { |s| work << { type: :youtube_transcript, record: s } }

    # ─────────────────────────────────────────────────────────
    # 3. Tweet videos needing transcription (Whisper API)
    # ─────────────────────────────────────────────────────────
    ContentMedia.joins(:content_source)
      .where(content_sources: { id: source_ids })
      .where(media_type: :video)
      .where(ocr_completed_at: nil)  # Uses ocr_completed_at for video transcript too
      .where("content_media.error_count < ?", max_retries)
      .find_each { |m| work << { type: :video_transcribe, record: m } }

    # ─────────────────────────────────────────────────────────
    # 4. Images needing OCR + description (Claude Vision)
    #    - Photos from tweets/articles
    #    - PDF charts (extracted by MistralOcrService)
    # ─────────────────────────────────────────────────────────
    ContentMedia.joins(:content_source)
      .where(content_sources: { id: source_ids })
      .where(media_type: %i[photo pdf_chart])
      .where(ocr_completed_at: nil)
      .where.not(processing_status: :error)
      .where("content_media.error_count < ?", max_retries)
      .find_each { |m| work << { type: :image_ocr, record: m } }

    work
  end

  def process_work_item(work)
    case work[:type]
    when :crawl
      crawl_safely(work[:record])
    when :youtube_transcript
      youtube_transcript_safely(work[:record])
    when :video_transcribe
      video_transcribe_safely(work[:record])
    when :image_ocr
      image_ocr_safely(work[:record])
    end
  end

  # Wrapper with timeout + Sentry reporting
  # Note: Outcome recording happens inside the safe methods (success or failure)
  def process_with_timeout(work)
    start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    @work_start_time = start_time  # Make available to safe methods

    Timeout.timeout(WORK_ITEM_TIMEOUT) do
      process_work_item(work)
    end

    duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)

    ilog "Completed #{work[:type]} for #{work[:record].class.name}##{work[:record].id}",
         duration_ms: duration_ms,
         content_source: work[:record].is_a?(ContentSource) ? work[:record] : nil,
         content_media: work[:record].is_a?(ContentMedia) ? work[:record] : nil

  rescue Timeout::Error => e
    duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)

    Sentry.capture_exception(e, level: :warning, extra: {
      work_type: work[:type],
      record_id: work[:record].id,
      timeout_seconds: WORK_ITEM_TIMEOUT,
      xpost_id: @xpost&.id
    })
    work[:record].mark_error!("Timeout after #{WORK_ITEM_TIMEOUT}s")

    # Record timeout outcome
    record_outcome(work, :timeout, duration_ms: duration_ms, error: e)

    # Track for degradation reporting
    if work[:record].is_a?(ContentSource)
      track_degraded_url(work[:record], "Timeout after #{WORK_ITEM_TIMEOUT}s")
    elsif work[:record].is_a?(ContentMedia)
      track_degraded_media(work[:record], "Timeout after #{WORK_ITEM_TIMEOUT}s")
    end
    ilog "Timeout on #{work[:type]} for #{work[:record].class.name}##{work[:record].id}", level: :warn
  end

  # Record a work item outcome (success or failure)
  # outcome_type can be :success, :api_error, :timeout, :code_error, :rate_limited
  def record_outcome(work, outcome_type, duration_ms: nil, error: nil)
    return unless @processing_run

    opts = {
      processing_run: @processing_run,
      operation_type: work[:type].to_s,
      service_name: service_for_type(work[:type]),
      duration_ms: duration_ms,
      pass_number: @current_pass,
      batch_number: @current_batch,
      content_source: work[:record].is_a?(ContentSource) ? work[:record] : nil,
      content_media: work[:record].is_a?(ContentMedia) ? work[:record] : nil
    }

    if outcome_type == :success
      ProcessingOutcome.record_success(**opts)
    else
      # For failures, create a dummy error if none provided
      err = error || StandardError.new("Unknown error")
      ProcessingOutcome.record_failure(**opts, error: err)
    end
  rescue => e
    # Don't let outcome recording crash the job
    Rails.logger.error "[ProcessJob] Failed to record outcome: #{e.message}"
  end

  # Map work type to service name for tracking
  def service_for_type(type)
    case type
    when :crawl then "firecrawl"
    when :youtube_transcript then "supadata"
    when :video_transcribe then "whisper"
    when :image_ocr then "claude_vision"
    else type.to_s
    end
  end

  # Calculate elapsed time since work item started
  def work_elapsed_ms
    return nil unless @work_start_time
    ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - @work_start_time) * 1000).round(1)
  end

  # Article/PDF crawling via Firecrawl + MistralOCR
  def crawl_safely(source)
    source.reset_crawl_for_retry! if source.crawl_crawl_error?
    UrlContentFetcher.fetch(source.source_url, source: source, verbose: @verbose)
    # Record success outcome
    record_outcome({ type: :crawl, record: source }, :success, duration_ms: work_elapsed_ms)
  rescue => e
    source.mark_crawl_error!(e.message)
    track_degraded_url(source, e.message)
    # Record failure outcome
    record_outcome({ type: :crawl, record: source }, :api_error, duration_ms: work_elapsed_ms, error: e)
    ilog "Crawl error for ContentSource##{source.id}: #{e.message}", level: :warn
    # Note: We don't re-raise so job continues with other work items
  end

  # YouTube transcript via Supadata API
  def youtube_transcript_safely(source)
    source.reset_crawl_for_retry! if source.crawl_crawl_error?

    video_id = source.metadata&.dig("video_id") || YoutubeUrlDetector.extract_video_id(source.source_url)
    return unless video_id

    result = YoutubeTranscriptService.new(verbose: @verbose).fetch_transcript(video_id)

    if result[:success]
      source.update!(
        title: result[:title] || source.title || "YouTube Video",
        raw_content: result[:transcript],
        word_count: result[:transcript]&.split(/\s+/)&.count,
        crawl_status: :crawl_complete,
        last_fetched_at: Time.current,
        metadata: (source.metadata || {}).merge(
          "channel" => result[:channel],
          "duration_seconds" => result[:duration],
          "transcript_source" => result[:source]
        )
      )
      # Record success outcome
      record_outcome({ type: :youtube_transcript, record: source }, :success, duration_ms: work_elapsed_ms)
    else
      source.mark_crawl_error!(result[:error])
      track_degraded_url(source, result[:error])
      # Record failure outcome for API error
      record_outcome({ type: :youtube_transcript, record: source }, :api_error,
                     duration_ms: work_elapsed_ms, error: StandardError.new(result[:error]))
    end
  rescue => e
    source.mark_crawl_error!(e.message)
    track_degraded_url(source, e.message)
    record_outcome({ type: :youtube_transcript, record: source }, :api_error, duration_ms: work_elapsed_ms, error: e)
    ilog "YouTube transcript error for ContentSource##{source.id}: #{e.message}", level: :warn
  end

  # Tweet video transcription via Whisper API
  def video_transcribe_safely(media)
    VideoTranscriber.new(verbose: @verbose).transcribe_single(media)
    # Record success outcome
    record_outcome({ type: :video_transcribe, record: media }, :success, duration_ms: work_elapsed_ms)
  rescue => e
    media.mark_error!(e.message)
    track_degraded_media(media, e.message)
    record_outcome({ type: :video_transcribe, record: media }, :api_error, duration_ms: work_elapsed_ms, error: e)
    ilog "Video transcribe error for ContentMedia##{media.id}: #{e.message}", level: :warn
  end

  # Image OCR + visual description via Claude Vision
  def image_ocr_safely(media)
    MediaTextExtractor.new(verbose: @verbose).extract_text(media)
    # Record success outcome
    record_outcome({ type: :image_ocr, record: media }, :success, duration_ms: work_elapsed_ms)
  rescue => e
    media.mark_error!(e.message)
    track_degraded_media(media, e.message)
    record_outcome({ type: :image_ocr, record: media }, :api_error, duration_ms: work_elapsed_ms, error: e)
    ilog "Image OCR error for ContentMedia##{media.id}: #{e.message}", level: :warn
  end

  # Track failed URL for degradation reporting
  def track_degraded_url(source, error)
    @degraded_items[:urls] << {
      url: source.source_url,
      type: source.source_type,
      error: error.to_s.truncate(200)
    }
  end

  # Track failed media for degradation reporting
  def track_degraded_media(media, error)
    @degraded_items[:media] << {
      id: media.id,
      type: media.media_type,
      error: error.to_s.truncate(200)
    }
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 3: CHECK COMPLETENESS
  # ═══════════════════════════════════════════════════════════════════════════
  def step_3_check_complete
    bundle = @xpost.content_bundle
    return unless bundle
    return if should_stop?  # GracefulShutdown

    @xpost.update!(processing_step: :checking_completeness)

    result = bundle.check_completeness!

    if result[:complete]
      @xpost.update!(processing_step: :bundle_ready)
      ilog "Bundle complete"
    else
      has_retriable = result[:issues].any? { |i| !i.include?("permanently") }
      if has_retriable
        raise "Bundle incomplete: #{result[:issues].first(2).join('; ')}"
      else
        # All failures permanent - proceed anyway (best effort)
        @xpost.update!(processing_step: :bundle_ready)
        ilog "Bundle has permanent failures, proceeding anyway", level: :warn,
             metadata: { issues: result[:issues] }
      end
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 4: EVALUATE WORTHINESS (skipped for corpus mode)
  # ═══════════════════════════════════════════════════════════════════════════
  def step_4_evaluate
    bundle = @xpost.content_bundle
    return unless bundle
    return if should_stop?  # GracefulShutdown

    # CORPUS MODE: Skip evaluation for pre-2026 tweets
    if @xpost.tweeted_at.to_date < POST_GENERATION_CUTOFF
      @xpost.update!(processing_step: :corpus_only)
      ilog "Pre-#{POST_GENERATION_CUTOFF.year} tweet - corpus mode (skipping post generation)"
      return
    end

    # Skip if not from Garry (only Garry's tweets become posts)
    unless @xpost.author_username == "garrytan"
      @xpost.update!(processing_step: :skipped)
      ilog "Non-Garry tweet - skipping"
      return
    end

    # Skip if already evaluated
    return if bundle.worthiness_evaluated_at.present?

    @xpost.update!(processing_step: :evaluating)
    is_worthy = PostWorthinessEvaluator.new(bundle).evaluate!
    @xpost.update!(processing_step: is_worthy ? :worthy : :not_worthy)
    ilog "Worthiness: #{is_worthy ? 'worthy' : 'not worthy'}"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 5: GENERATE POST (skipped for corpus mode and non-worthy)
  # IMPORTANT: Must always update processing_step to avoid limbo state
  # ═══════════════════════════════════════════════════════════════════════════
  def step_5_generate
    bundle = @xpost.content_bundle
    return unless bundle
    return if @xpost.step_corpus_only?  # Skip for corpus mode
    return if @xpost.step_skipped?      # Skip for non-Garry
    return if should_stop?              # GracefulShutdown

    # Handle not-worthy bundles - don't leave in limbo
    unless bundle.post_worthy?
      @xpost.update!(processing_step: :not_worthy) unless @xpost.step_not_worthy?
      return
    end

    # Handle already-generated posts (idempotent)
    if bundle.post.present?
      @xpost.update!(processing_step: :complete, post_id: bundle.post.id, post_generated_at: Time.current)
      ilog "Post already exists: Post##{bundle.post.id}"
      return
    end

    @xpost.update!(processing_step: :generating)
    post = PostGenerationService.new(bundle).generate!

    if post
      @xpost.update!(
        processing_step: :complete,
        post_id: post.id,
        post_generated_at: Time.current
      )
      ilog "Generated Post##{post.id}: #{post.title.truncate(50)}"
    else
      @xpost.update!(processing_step: :not_worthy)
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
    @xpost.update!(
      degraded_reason: "timeout",
      degraded_details: @degraded_items,
      can_retry: true,
      processing_attempted_at: Time.current
    )

    # Mark run as timed out (degraded)
    @processing_run&.timeout!(final_step: @current_step.to_s)

    # If we have a bundle, try to generate anyway with whatever content we have
    if @xpost.content_bundle.present?
      ilog "Attempting post generation with partial content"
      begin
        attempt_degraded_generation
      rescue => gen_error
        ilog "Degraded generation failed: #{gen_error.message}", level: :warn
        @xpost.update!(
          processing_step: :failed,
          processing_error: "Timeout + generation failed: #{gen_error.message}"
        )
      end
    else
      # No bundle at all - timeout happened during ingestion
      @xpost.update!(
        processing_step: :failed,
        processing_error: "Timeout during ingestion - no content available"
      )
    end
  end

  def collect_degradation_details
    return unless @xpost.content_bundle.present?

    bundle = @xpost.content_bundle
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
    bundle = @xpost.content_bundle

    # Skip corpus mode
    if @xpost.tweeted_at.to_date < POST_GENERATION_CUTOFF
      @xpost.update!(processing_step: :corpus_only)
      ilog "Pre-#{POST_GENERATION_CUTOFF.year} tweet - corpus mode (degraded)"
      return
    end

    # Skip non-Garry
    unless @xpost.author_username == "garrytan"
      @xpost.update!(processing_step: :skipped)
      ilog "Non-Garry tweet - skipping (degraded)"
      return
    end

    # Evaluate if not done
    unless bundle.worthiness_evaluated_at.present?
      is_worthy = PostWorthinessEvaluator.new(bundle).evaluate!
      unless is_worthy
        @xpost.update!(processing_step: :not_worthy)
        ilog "Not worthy (degraded evaluation)"
        return
      end
    end

    return unless bundle.post_worthy?

    # Already has a post?
    if bundle.post.present?
      @xpost.update!(processing_step: :complete, post_id: bundle.post.id, post_generated_at: Time.current)
      ilog "Post already exists (degraded): Post##{bundle.post.id}"
      return
    end

    # Generate with partial content
    @xpost.update!(processing_step: :generating)
    post = PostGenerationService.new(bundle).generate!

    if post
      @xpost.update!(
        processing_step: :complete,
        post_id: post.id,
        post_generated_at: Time.current
      )
      ilog "Generated degraded Post##{post.id}: #{post.title.truncate(50)}"
    else
      @xpost.update!(processing_step: :not_worthy)
      ilog "Degraded generation returned nil"
    end
  end
end
