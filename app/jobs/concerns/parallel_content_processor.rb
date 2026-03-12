# Shared parallel I/O processing for jobs that need to crawl URLs, OCR images,
# process tweet media, and transcribe videos in parallel.
#
# Used by:
#   - ProcessJob (tweets → ContentSources → parallel processing)
#   - PostReingestJob (posts → ContentBundles → parallel processing)
#
# Work types:
#   :crawl              - Articles, PDFs, YouTube, social media via UrlContentFetcher
#                         Articles and social media get post-processing: ingest + media + affinity score
#   :tweet_media         - Tweet images/videos via ContentMediaProcessor
#                         Media data read from XPost.raw_api_response
#   :youtube_transcript  - (legacy, retained for manually-created youtube_video sources)
#   :video_transcribe    - Tweet video transcription via Whisper
#   :image_ocr           - Image OCR + description via Claude Vision
#
# Key features:
#   - Concurrent::Promises for parallel execution
#   - Per-item timeout (5 minutes)
#   - Overall timeout awareness (don't start work if no time left)
#   - ProcessingOutcome tracking for observability
#   - Batch-level timeout on .wait() (prevents indefinite hangs)
#   - SYNCHRONOUS_MODE for debugging
#   - Smart error handling (4xx vs 5xx, rate limits)
#   - Two-phase error handling in crawl_safely (fetch vs post-process)
#
module ParallelContentProcessor
  extend ActiveSupport::Concern

  # Constants
  MAX_PARALLEL_PASSES = 5      # Prevent infinite loops
  BATCH_SIZE = ENV.fetch("PIO_BATCH_SIZE", 8).to_i  # Pool(25) - SQ threads(8) = 17 spare; 8 is safe with 2 concurrent batches
  WORK_ITEM_TIMEOUT = 300      # 5 min timeout per item
  OVERALL_TIMEOUT = 15.minutes # Default max time for entire job

  included do
    # Instance variables that including classes should set
    attr_accessor :verbose, :degraded_items, :processing_run, :job_start_time, :current_pass, :current_batch
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # MAIN PARALLEL I/O LOOP
  # ═══════════════════════════════════════════════════════════════════════════

  def run_parallel_io(bundle:, overall_timeout: OVERALL_TIMEOUT)
    return unless bundle

    @job_start_time ||= Process.clock_gettime(Process::CLOCK_MONOTONIC)
    @degraded_items ||= { urls: [], media: [], services: [] }
    @current_pass = 0
    @current_batch = 0

    pass = 0
    loop do
      pass += 1
      @current_pass = pass

      # Safety: prevent infinite loops
      if pass > MAX_PARALLEL_PASSES
        pio_log "Hit max passes (#{MAX_PARALLEL_PASSES}), stopping", level: :warn
        break
      end

      # Check if we have enough time for another pass (5 min item + 30s buffer)
      elapsed = Process.clock_gettime(Process::CLOCK_MONOTONIC) - @job_start_time
      remaining = overall_timeout - elapsed
      if remaining < WORK_ITEM_TIMEOUT + 30
        pio_log "Insufficient time remaining (#{remaining.round}s), stopping", level: :warn
        break
      end

      # GracefulShutdown check (if included)
      break if respond_to?(:should_stop?) && should_stop?

      pending_work = collect_all_pending_work(bundle)
      break if pending_work.empty?

      pio_log "Pass #{pass}: #{pending_work.size} items"

      # Process in batches
      process_batches(pending_work, overall_timeout: overall_timeout)

      # Reload bundle to pick up newly created records
      bundle.reload
    end

    pio_log "Parallel I/O complete after #{pass} passes"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # WORK COLLECTION
  # ═══════════════════════════════════════════════════════════════════════════

  def collect_all_pending_work(bundle)
    work = []
    max_retries = AppConstants.max_retry_count
    source_ids = bundle.content_sources.pluck(:id)

    # 1. URLs needing crawl (articles, PDFs, AND YouTube — decision 1A)
    #    YouTube routed through :crawl because UrlContentFetcher.fetch handles
    #    full YouTube flow (transcript + thumbnail) in one call
    bundle.content_sources
      .where(source_type: %w[article pdf_document youtube_video] + ContentSource::SOCIAL_MEDIA_TYPES)
      .where(crawl_status: %w[pending crawl_pending crawl_error])
      .where("error_count < ?", max_retries)
      .find_each { |s| work << { type: :crawl, record: s } }

    # 2. Tweet media needing processing (ContentMediaProcessor)
    #    Flagged during ThreadIngestionService.process_media() — decision 6A
    #    Media data read from XPost.raw_api_response at processing time — decision 3A
    bundle.content_sources
      .where(source_type: "tweet")
      .where("metadata->>'tweet_media_pending' = ?", "true")
      .where("error_count < ?", max_retries)
      .find_each { |s| work << { type: :tweet_media, record: s } }

    # 3. Tweet videos needing transcription (Whisper API)
    ContentMedia.joins(:content_source)
      .where(content_sources: { id: source_ids })
      .where(media_type: :video)
      .where(ocr_completed_at: nil)
      .where("content_media.error_count < ?", max_retries)
      .find_each { |m| work << { type: :video_transcribe, record: m } }

    # 4. Images needing OCR + description (Claude Vision)
    ContentMedia.joins(:content_source)
      .joins("INNER JOIN active_storage_attachments ON active_storage_attachments.record_id = content_media.id AND active_storage_attachments.record_type = 'ContentMedia' AND active_storage_attachments.name = 'file'")
      .where(content_sources: { id: source_ids })
      .where(media_type: %i[photo pdf_chart])
      .where(ocr_completed_at: nil)
      .where.not(processing_status: :error)
      .where("content_media.error_count < ?", max_retries)
      .find_each { |m| work << { type: :image_ocr, record: m } }

    # Sort by priority (root content first)
    work.sort_by { |w| work_priority(w, bundle) }
  end

  # Priority ordering - process root content first
  def work_priority(work, bundle)
    record = work[:record]
    case
    when record.is_a?(ContentSource) && root_source?(record, bundle)
      1  # Root content first
    when record.is_a?(ContentMedia) && root_source?(record.content_source, bundle)
      2  # Media from root
    when record.is_a?(ContentSource)
      3  # Other sources (quoted tweets, etc)
    else
      4  # Everything else (article images)
    end
  end

  def root_source?(source, bundle)
    return false unless source
    bundle.root_content_source_id == source.id
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # BATCH PROCESSING
  # ═══════════════════════════════════════════════════════════════════════════

  def process_batches(pending_work, overall_timeout: OVERALL_TIMEOUT)
    batch_num = 0
    pending_work.each_slice(BATCH_SIZE) do |batch|
      batch_num += 1
      @current_batch = batch_num

      if ENV['SYNCHRONOUS_MODE'] == 'true'
        # Process one at a time for debugging - isolates concurrency issues
        pio_log "  Batch #{batch_num} (SYNCHRONOUS MODE): #{batch.size} items"
        batch.each { |work| process_with_timeout(work) }
      else
        # Normal parallel processing
        pio_log "  Batch #{batch_num}: #{batch.size} items in parallel"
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
              thread_id: Thread.current.object_id
            })
          end
        end

        # Wait for batch to complete (with timeout to prevent indefinite hangs)
        remaining = overall_timeout - (Process.clock_gettime(Process::CLOCK_MONOTONIC) - @job_start_time)
        resolved = Concurrent::Promises.zip(*futures).wait([remaining, 30].max)
        raise Timeout::Error, "Batch wait exceeded timeout (#{remaining.round}s remaining)" unless resolved
      end
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # WORK ITEM PROCESSING
  # ═══════════════════════════════════════════════════════════════════════════

  def process_work_item(work)
    case work[:type]
    when :crawl
      crawl_safely(work[:record])
    when :tweet_media
      tweet_media_safely(work[:record])
    when :youtube_transcript
      youtube_transcript_safely(work[:record])
    when :video_transcribe
      video_transcribe_safely(work[:record])
    when :image_ocr
      image_ocr_safely(work[:record])
    end
  end

  def process_with_timeout(work)
    start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    @work_start_time = start_time

    # Create running outcome record (for real-time status)
    outcome = create_outcome_record(work, status: "running")

    Timeout.timeout(WORK_ITEM_TIMEOUT) do
      process_work_item(work)
    end

    duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)

    # Update outcome to success
    outcome&.update!(status: "success", outcome: "success", duration_ms: duration_ms, completed_at: Time.current)

    pio_log "    ✓ #{work[:type]} for #{work[:record].class.name}##{work[:record].id} (#{duration_ms}ms)"

  rescue Timeout::Error => e
    duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)

    Sentry.capture_exception(e, level: :warning, extra: {
      work_type: work[:type],
      record_id: work[:record].id,
      timeout_seconds: WORK_ITEM_TIMEOUT
    })
    mark_record_error!(work[:record], "Timeout after #{WORK_ITEM_TIMEOUT}s")

    outcome&.update!(status: "failed", outcome: "timeout", duration_ms: duration_ms, completed_at: Time.current)

    track_degraded_item(work, "Timeout after #{WORK_ITEM_TIMEOUT}s")
    pio_log "    ✗ Timeout on #{work[:type]} for #{work[:record].class.name}##{work[:record].id}", level: :warn

  rescue => e
    # Catch any other exception (including errors during processing)
    duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)
    classified_outcome = ProcessingOutcome.classify_error(e)

    # Extract Faraday response body for better error messages
    error_msg = e.message
    if e.respond_to?(:response) && e.response.is_a?(Hash)
      response_body = e.response[:body] rescue nil
      if response_body.present? && !error_msg.include?(response_body.to_s[0..100])
        error_msg = "#{e.message} | Response: #{response_body}"
      end
    end

    outcome&.update!(status: "failed", outcome: classified_outcome, duration_ms: duration_ms,
                     completed_at: Time.current, error_class: e.class.name,
                     error_message: error_msg.truncate(2000))

    track_degraded_item(work, error_msg)
    pio_log "    ✗ Error on #{work[:type]} for #{work[:record].class.name}##{work[:record].id}: #{error_msg}", level: :warn
    # Don't re-raise - we want to continue processing other items

  ensure
    # CRITICAL: If outcome still has status "running", the DB write in rescue block
    # may have failed (e.g., timeout fired mid-write). Mark as failed to prevent
    # stuck "running" records.
    if outcome
      begin
        outcome.reload
        if outcome.status == "running"
          duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)
          outcome.update!(status: "failed", outcome: "unknown_failure", duration_ms: duration_ms, completed_at: Time.current)
          pio_log "    ✗ Cleaned up stuck 'running' outcome for #{work[:type]}", level: :warn
        end
      rescue ActiveRecord::RecordNotFound
        # Outcome was deleted, nothing to clean up
      rescue => e
        Rails.logger.error "[ParallelContentProcessor] Failed to clean up stuck outcome: #{e.message}"
      end
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # SAFE PROCESSING METHODS
  # ═══════════════════════════════════════════════════════════════════════════

  def crawl_safely(source)
    source.reset_crawl_for_retry! if source.crawl_crawl_error?

    # PHASE 1: Fetch content
    UrlContentFetcher.fetch(source.source_url, source: source, verbose: @verbose)

    # PHASE 2: Article post-processing (decision 2B — folded into crawl_safely)
    # Guard: only articles get post-processing (decision 7A)
    if source.reload.crawl_crawl_complete? && (source.source_type == "article" || source.source_type.in?(ContentSource::SOCIAL_MEDIA_TYPES))
      begin
        ContentIngestionService.new(source).ingest if source.raw_content.present?
        ContentMediaProcessor.process(source, verbose: @verbose) unless source.source_type.in?(ContentSource::SOCIAL_MEDIA_TYPES)
        source.update!(body_images_processed_at: Time.current)
        AffinityScoreAgent.new(source).score!
      rescue => e
        # Decision 5A: post-process errors don't reset crawl_status
        pio_log "    Article post-processing error (crawl preserved): #{e.message}", level: :warn
        source.update!(last_error: "post_process: #{e.message}")
        # Don't re-raise — the crawl succeeded, post-processing can be retried
      end
    end
  rescue FirecrawlService::RateLimitError => e
    # Rate limited - transient, mark for retry and record failure
    wait_time = e.retry_after || 60
    pio_log "    Rate limited, marking for retry (wait #{wait_time}s)", level: :warn
    source.update!(last_error: e.message, error_count: source.error_count + 1)
    track_degraded_item({ type: :crawl, record: source }, e.message)
    raise  # Re-raise so outcome is marked failed
  rescue FirecrawlService::ClientError => e
    # 4xx - permanent failure, don't retry
    source.update!(crawl_status: "crawl_error", error_count: 99, last_error: e.message)
    track_degraded_item({ type: :crawl, record: source }, e.message)
    pio_log "    Client error (permanent): #{e.message}", level: :warn
    raise  # Re-raise so outcome is marked failed
  rescue FirecrawlService::ServerError => e
    # 5xx - transient, increment error_count for retry
    source.mark_crawl_error!(e.message)
    track_degraded_item({ type: :crawl, record: source }, e.message)
    pio_log "    Server error (will retry): #{e.message}", level: :warn
    raise  # Re-raise so outcome is marked failed
  rescue => e
    source.mark_crawl_error!(e.message)
    track_degraded_item({ type: :crawl, record: source }, e.message)
    pio_log "    Crawl error: #{e.message}", level: :warn
    raise  # Re-raise so outcome is marked failed
  end

  def tweet_media_safely(source)
    # Look up XPost for raw_api_response containing _media_includes (decision 3A)
    tweet_id = source.metadata&.dig("tweet_id")
    x_post = XPost.find_by(tweet_id: tweet_id) if tweet_id

    media_includes = x_post&.raw_api_response&.dig("_media_includes")
    unless media_includes.present?
      pio_log "    No media includes found for tweet #{tweet_id}, clearing flag"
      source.update!(metadata: source.metadata.except("tweet_media_pending"))
      return
    end

    # Skip if already processed (idempotent)
    if source.content_media.any?
      pio_log "    Tweet media already processed, clearing flag"
      source.update!(metadata: source.metadata.except("tweet_media_pending"))
      return
    end

    ContentMediaProcessor.process(source, context: {
      x_api_media: media_includes,
      tweet_data: x_post.raw_api_response
    }, verbose: @verbose)

    # Clear the pending flag
    source.update!(metadata: source.metadata.except("tweet_media_pending"))
    pio_log "    Tweet media processed successfully"
  rescue => e
    source.mark_crawl_error!(e.message)
    track_degraded_item({ type: :tweet_media, record: source }, e.message)
    pio_log "    Tweet media error: #{e.message}", level: :warn
    raise  # Re-raise for ProcessingOutcome tracking
  end

  def youtube_transcript_safely(source)
    source.reset_crawl_for_retry! if source.crawl_crawl_error?

    video_id = source.metadata&.dig("video_id") || YoutubeUrlDetector.extract_video_id(source.source_url)
    raise "Could not extract YouTube video ID from #{source.source_url}" unless video_id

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

      # Summarize if needed (long transcripts)
      source.summarize_if_needed!(verbose: @verbose)
    else
      source.mark_crawl_error!(result[:error])
      track_degraded_item({ type: :youtube_transcript, record: source }, result[:error])
      raise "YouTube transcript failed: #{result[:error]}"
    end
  rescue => e
    source.mark_crawl_error!(e.message) unless source.crawl_crawl_error?
    track_degraded_item({ type: :youtube_transcript, record: source }, e.message)
    pio_log "    YouTube transcript error: #{e.message}", level: :warn
    raise  # Re-raise so outcome is marked failed
  end

  def video_transcribe_safely(media)
    # Mark as processing before starting
    media.mark_processing_transcription! unless media.status_processing_transcription?

    result = VideoTranscriber.new(verbose: @verbose).transcribe_single(media)

    # transcribe_single now raises on error, so we only handle success/skipped
    case result
    when :success
      media.mark_complete! unless media.ocr_completed_at.present?
      pio_log "    Video transcribed successfully"
    when :skipped
      # Silent video or already processed - mark complete
      media.update!(ocr_completed_at: Time.current) unless media.ocr_completed_at.present?
      pio_log "    Video transcription skipped (silent or already done)"
    end
  rescue => e
    # Error is logged here AND in ProcessingOutcome via re-raise
    media.mark_error!(e.message)
    track_degraded_item({ type: :video_transcribe, record: media }, e.message)
    pio_log "    Video transcribe error: #{e.message}", level: :warn
    raise  # Re-raise so outcome is marked as failed in ProcessingOutcome
  end

  def image_ocr_safely(media)
    MediaTextExtractor.new(verbose: @verbose).extract_text(media)
  rescue => e
    media.mark_error!(e.message)
    track_degraded_item({ type: :image_ocr, record: media }, e.message)
    pio_log "    Image OCR error: #{e.message}", level: :warn
    raise  # Re-raise so outcome is marked failed
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # TRACKING & LOGGING
  # ═══════════════════════════════════════════════════════════════════════════

  def track_degraded_item(work, error)
    @degraded_items ||= { urls: [], media: [], services: [] }

    if work[:record].is_a?(ContentSource)
      @degraded_items[:urls] << {
        url: work[:record].source_url,
        type: work[:record].source_type,
        error: error.to_s.truncate(200)
      }
    elsif work[:record].is_a?(ContentMedia)
      @degraded_items[:media] << {
        id: work[:record].id,
        type: work[:record].media_type,
        error: error.to_s.truncate(200)
      }
    end
  end

  def create_outcome_record(work, status: "running")
    return nil unless @processing_run

    @processing_run.outcomes.create!(
      operation_type: work[:type].to_s,
      service_name: service_for_type(work[:type]),
      target_url: work_item_description(work),
      status: status,
      outcome: "unknown_failure", # Default for running - will be updated to success/error on completion
      started_at: Time.current,
      pass_number: @current_pass,
      batch_number: @current_batch,
      content_source: work[:record].is_a?(ContentSource) ? work[:record] : nil,
      content_media: work[:record].is_a?(ContentMedia) ? work[:record] : nil
    )
  rescue => e
    Rails.logger.error "[ParallelContentProcessor] Failed to create outcome record: #{e.message}"
    nil
  end

  def service_for_type(type)
    case type
    when :crawl then "firecrawl"
    when :tweet_media then "content_media_processor"
    when :youtube_transcript then "supadata"
    when :video_transcribe then "whisper"
    when :image_ocr then "claude_vision"
    else type.to_s
    end
  end

  def work_item_description(work)
    case work[:type]
    when :crawl, :youtube_transcript
      work[:record].source_url.truncate(150)
    when :tweet_media
      "tweet media for #{work[:record].source_url.truncate(150)}"
    when :video_transcribe, :image_ocr
      "ContentMedia ##{work[:record].id}"
    else
      "#{work[:type]} ##{work[:record].id}"
    end
  end

  # Mark error on the appropriate record type
  # ContentSource uses mark_crawl_error!, ContentMedia uses mark_error!
  def mark_record_error!(record, message)
    if record.is_a?(ContentSource)
      record.mark_crawl_error!(message)
    elsif record.respond_to?(:mark_error!)
      record.mark_error!(message)
    else
      # Fallback: just update error fields directly
      record.update!(last_error: message, error_count: record.error_count + 1)
    end
  end

  # Logging helper (uses IngestLoggable if available, or Rails.logger)
  def pio_log(message, level: :info, **opts)
    if respond_to?(:ilog)
      ilog(message, level: level, **opts)
    else
      Rails.logger.send(level, "[ParallelContentProcessor] #{message}")
      puts "[PIO] #{message}" if @verbose
    end
  end
end
