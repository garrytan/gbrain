require "test_helper"

# Unit tests for ParallelContentProcessor: work collection, tracking, outcome classification, helpers
class ParallelContentProcessorCollectionTest < ActiveSupport::TestCase
  include FailureScenarioHelper

  setup do
    setup_test_bundle_with_all_work_types

    # Create a simple test class that includes the concern
    @processor = TestProcessor.new(@bundle, @post)
  end

  teardown do
    ENV.delete('SYNCHRONOUS_MODE')
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # WORK COLLECTION TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "collect_all_pending_work finds all pending items" do
    # Attach a file to image_media so it gets picked up for OCR
    @image_media.file.attach(
      io: StringIO.new("fake image data"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    work = @processor.collect_all_pending_work(@bundle)

    # Should find: article+youtube (crawl), tweet_media, video (transcribe), image (ocr)
    types = work.map { |w| w[:type] }
    assert_includes types, :crawl, "Should find article/YouTube needing crawl"
    assert_includes types, :tweet_media, "Should find tweet media needing processing"
    assert_includes types, :video_transcribe, "Should find video needing transcription"
    assert_includes types, :image_ocr, "Should find image needing OCR"

    # YouTube now goes through :crawl (decision 1A), not :youtube_transcript
    crawl_records = work.select { |w| w[:type] == :crawl }.map { |w| w[:record] }
    assert_includes crawl_records, @article_source, "Crawl should include article"
    assert_includes crawl_records, @youtube_source, "Crawl should include YouTube"
  end

  test "collect_all_pending_work excludes completed items" do
    # Mark article as crawled
    @article_source.update!(crawl_status: "crawl_complete")

    work = @processor.collect_all_pending_work(@bundle)

    crawl_records = work.select { |w| w[:type] == :crawl }.map { |w| w[:record] }
    refute_includes crawl_records, @article_source, "Should not find already-crawled article"
    # YouTube should still be found (it's pending)
    assert_includes crawl_records, @youtube_source, "Should still find pending YouTube"
  end

  test "collect_all_pending_work excludes items at max error count" do
    max_retries = AppConstants.max_retry_count
    @article_source.update!(error_count: max_retries)

    work = @processor.collect_all_pending_work(@bundle)

    crawl_records = work.select { |w| w[:type] == :crawl }.map { |w| w[:record] }
    refute_includes crawl_records, @article_source, "Should not find article at max error count"
    # YouTube should still be found (error_count is 0)
    assert_includes crawl_records, @youtube_source, "Should still find YouTube with low error count"
  end

  test "collect_all_pending_work excludes images without file attached" do
    # Create an orphaned image - no file attached
    orphaned_image = @root_source.content_media.create!(
      media_type: :photo,
      processing_status: :pending,
      original_url: "https://example.com/missing.jpg"
      # Note: no file.attach() call, so file.attached? is false
    )

    work = @processor.collect_all_pending_work(@bundle)

    # Should NOT include the orphaned image (no file)
    ocr_records = work.select { |w| w[:type] == :image_ocr }.map { |w| w[:record].id }
    refute_includes ocr_records, orphaned_image.id, "Should not find image without file attached"

    # The @image_media from setup HAS a file attached, so it SHOULD be found
    assert_includes ocr_records, @image_media.id, "Should find image with file attached"
  end

  test "work_priority sorts root content first" do
    # Mark article as root
    @bundle.update!(root_content_source: @article_source)

    work = @processor.collect_all_pending_work(@bundle)

    first_item = work.first
    assert_equal :crawl, first_item[:type], "Root source should be processed first"
    assert_equal @article_source.id, first_item[:record].id
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # TRACKING TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "track_degraded_item adds URL to degraded list" do
    work = { type: :crawl, record: @article_source }

    @processor.track_degraded_item(work, "Test error")

    degraded_urls = @processor.degraded_items[:urls]
    assert_equal 1, degraded_urls.length
    assert_equal @article_source.source_url, degraded_urls.first[:url]
    assert_equal "article", degraded_urls.first[:type]
    assert_includes degraded_urls.first[:error], "Test error"
  end

  test "track_degraded_item adds media to degraded list" do
    work = { type: :video_transcribe, record: @video_media }

    @processor.track_degraded_item(work, "Transcription failed")

    degraded_media = @processor.degraded_items[:media]
    assert_equal 1, degraded_media.length
    assert_equal @video_media.id, degraded_media.first[:id]
    assert_equal "video", degraded_media.first[:type]
  end

  test "create_outcome_record creates valid ProcessingOutcome" do
    processing_run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      post: @post,
      content_bundle: @bundle,
      job_type: "TestProcessor"
    )
    @processor.processing_run = processing_run
    @processor.current_pass = 1
    @processor.current_batch = 2

    work = { type: :crawl, record: @article_source }
    outcome = @processor.create_outcome_record(work, status: "running")

    assert_not_nil outcome
    assert_equal "crawl", outcome.operation_type
    assert_equal "firecrawl", outcome.service_name
    assert_equal "running", outcome.status
    assert_equal "unknown_failure", outcome.outcome, "Running outcomes should default to unknown_failure"
    assert_equal 1, outcome.pass_number
    assert_equal 2, outcome.batch_number
    assert_equal @article_source.id, outcome.content_source_id
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # OUTCOME CLASSIFICATION TESTS
  # Verify ProcessingOutcome.classify_error returns correct outcome types
  # ═══════════════════════════════════════════════════════════════════════════

  test "classify_error returns timeout for Timeout::Error" do
    error = Timeout::Error.new("execution expired")
    assert_equal "timeout", ProcessingOutcome.classify_error(error)
  end

  test "classify_error returns code_error for Ruby errors" do
    assert_equal "code_error", ProcessingOutcome.classify_error(NoMethodError.new("undefined method"))
    assert_equal "code_error", ProcessingOutcome.classify_error(NameError.new("uninitialized constant"))
    assert_equal "code_error", ProcessingOutcome.classify_error(TypeError.new("wrong argument type"))
    assert_equal "code_error", ProcessingOutcome.classify_error(ArgumentError.new("wrong number of arguments"))
  end

  test "classify_error returns rate_limited for Firecrawl rate limit" do
    error = FirecrawlService::RateLimitError.new("Rate limited")
    assert_equal "rate_limited", ProcessingOutcome.classify_error(error)
  end

  test "classify_error returns client_error for Firecrawl 4xx errors" do
    error = FirecrawlService::ClientError.new("404 Not Found")
    assert_equal "client_error", ProcessingOutcome.classify_error(error)
  end

  test "classify_error returns server_error for Firecrawl 5xx errors" do
    error = FirecrawlService::ServerError.new("502 Bad Gateway")
    assert_equal "server_error", ProcessingOutcome.classify_error(error)
  end

  test "classify_error returns rate_limited for Faraday 429" do
    error = Faraday::TooManyRequestsError.new("429 Too Many Requests")
    assert_equal "rate_limited", ProcessingOutcome.classify_error(error)
  end

  test "classify_error returns auth_error for Faraday auth errors" do
    assert_equal "auth_error", ProcessingOutcome.classify_error(Faraday::UnauthorizedError.new("401"))
    assert_equal "auth_error", ProcessingOutcome.classify_error(Faraday::ForbiddenError.new("403"))
  end

  test "classify_error returns client_error for generic Faraday client errors" do
    error = Faraday::ClientError.new("400 Bad Request")
    assert_equal "client_error", ProcessingOutcome.classify_error(error)
  end

  test "classify_error returns server_error for Faraday server errors" do
    error = Faraday::ServerError.new("503 Service Unavailable")
    assert_equal "server_error", ProcessingOutcome.classify_error(error)
  end

  test "classify_error falls back to message-based classification" do
    # Rate limit in message
    assert_equal "rate_limited", ProcessingOutcome.classify_error(StandardError.new("429 rate limit exceeded"))
    assert_equal "rate_limited", ProcessingOutcome.classify_error(StandardError.new("quota exceeded"))

    # Auth in message
    assert_equal "auth_error", ProcessingOutcome.classify_error(StandardError.new("401 unauthorized"))
    assert_equal "auth_error", ProcessingOutcome.classify_error(StandardError.new("forbidden access"))

    # Client error in message
    assert_equal "client_error", ProcessingOutcome.classify_error(StandardError.new("404 not found"))

    # Server error in message
    assert_equal "server_error", ProcessingOutcome.classify_error(StandardError.new("502 bad gateway"))
    assert_equal "server_error", ProcessingOutcome.classify_error(StandardError.new("service unavailable"))

    # Generic falls to api_error
    assert_equal "api_error", ProcessingOutcome.classify_error(StandardError.new("Something went wrong"))
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # HELPER TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "service_for_type returns correct service names" do
    assert_equal "firecrawl", @processor.service_for_type(:crawl)
    assert_equal "content_media_processor", @processor.service_for_type(:tweet_media)
    assert_equal "supadata", @processor.service_for_type(:youtube_transcript)
    assert_equal "whisper", @processor.service_for_type(:video_transcribe)
    assert_equal "claude_vision", @processor.service_for_type(:image_ocr)
  end

  test "work_item_description formats correctly" do
    # URL-based work
    url_work = { type: :crawl, record: @article_source }
    desc = @processor.work_item_description(url_work)
    assert_includes desc, @article_source.source_url.truncate(150)

    # Tweet media work
    tweet_media_work = { type: :tweet_media, record: @tweet_media_source }
    desc = @processor.work_item_description(tweet_media_work)
    assert_includes desc, "tweet media for"

    # Media-based work
    media_work = { type: :video_transcribe, record: @video_media }
    desc = @processor.work_item_description(media_work)
    assert_includes desc, "ContentMedia ##{@video_media.id}"
  end

  private

  # Simple test class that includes the concern for testing
  class TestProcessor
    include ParallelContentProcessor

    attr_accessor :verbose, :degraded_items, :processing_run, :job_start_time, :current_pass, :current_batch

    def initialize(bundle, post)
      @bundle = bundle
      @post = post
      @verbose = true
      @degraded_items = { urls: [], media: [], services: [] }
      @job_start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      @current_pass = 0
      @current_batch = 0
    end

    def should_stop?
      false
    end

    # Override pio_log for testing
    def pio_log(message, level: :info)
      Rails.logger.send(level, "[TestProcessor] #{message}")
    end
  end
end
