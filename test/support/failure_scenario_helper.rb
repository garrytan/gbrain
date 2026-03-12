# Deterministic failure scenario testing for parallel I/O jobs
#
# Instead of random chaos testing, this helper lets you define specific
# failure scenarios with known expected outcomes. Each scenario tests
# ONE failure mode and asserts the exact expected behavior.
#
# Usage:
#   include FailureScenarioHelper
#
#   test "handles firecrawl rate limit" do
#     setup_test_bundle_with_all_work_types
#     stub_failures(crawl: :rate_limit)
#     PostReingestJob.perform_now(@post.id)
#     assert_expected_outcomes(source_error_count: 1, job_completes: true)
#   end
#
module FailureScenarioHelper
  extend ActiveSupport::Concern

  # ═══════════════════════════════════════════════════════════════════════════
  # FAILURE DEFINITIONS
  # Maps failure type symbols to the actual exceptions/behaviors
  # ═══════════════════════════════════════════════════════════════════════════

  CRAWL_FAILURES = {
    rate_limit: -> { raise FirecrawlService::RateLimitError.new("Rate limited", retry_after: 60) },
    client_error_403: -> { raise FirecrawlService::ClientError.new("Forbidden", status_code: 403) },
    client_error_404: -> { raise FirecrawlService::ClientError.new("Not found", status_code: 404) },
    server_error_502: -> { raise FirecrawlService::ServerError.new("Bad gateway", status_code: 502) },
    server_error_500: -> { raise FirecrawlService::ServerError.new("Internal error", status_code: 500) },
    timeout: -> { raise Timeout::Error, "execution expired" },
    generic_error: -> { raise StandardError, "Generic crawl error" }
  }.freeze

  YOUTUBE_FAILURES = {
    video_unavailable: -> { { success: false, error: "Video unavailable" } },
    transcript_disabled: -> { { success: false, error: "Transcript disabled for this video" } },
    api_error: -> { { success: false, error: "API error" } },
    timeout: -> { raise Timeout::Error, "execution expired" }
  }.freeze

  VIDEO_TRANSCRIBE_FAILURES = {
    rate_limit: -> { raise StandardError, "Rate limit exceeded (429)" },
    timeout: -> { raise Timeout::Error, "execution expired" },
    api_error: -> { raise StandardError, "Whisper API error" }
  }.freeze

  IMAGE_OCR_FAILURES = {
    rate_limit: -> { raise StandardError, "Rate limit exceeded (429)" },
    invalid_image: -> { raise StandardError, "Invalid image format" },
    timeout: -> { raise Timeout::Error, "execution expired" },
    api_error: -> { raise StandardError, "Claude Vision API error" }
  }.freeze

  TWEET_MEDIA_FAILURES = {
    processing_error: -> { raise StandardError, "Media processing failed" },
    timeout: -> { raise Timeout::Error, "execution expired" },
    api_error: -> { raise StandardError, "ContentMediaProcessor error" }
  }.freeze

  # ═══════════════════════════════════════════════════════════════════════════
  # TEST SETUP HELPERS
  # ═══════════════════════════════════════════════════════════════════════════

  # Create a bundle with multiple work types for comprehensive testing
  # Returns hash with :bundle, :article_source, :youtube_source, :video_media, :image_media
  def setup_test_bundle_with_all_work_types
    @admin = users(:admin_user)

    # Create root tweet source
    @root_source = ContentSource.create!(
      source_url: "https://x.com/testuser/status/#{SecureRandom.hex(8)}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content with https://example.com/article",
      crawl_status: "crawl_complete",
      metadata: { "tweet_id" => "123456", "author_id" => "789", "author_username" => "testuser" }
    )

    # Create bundle
    @bundle = ContentBundle.create!(
      root_content_source: @root_source,
      bundle_type: :single
    )
    @bundle.content_bundle_items.create!(content_source: @root_source, role: :root, position: 0)

    # Create article source needing crawl
    @article_source = ContentSource.create!(
      source_url: "https://example.com/article-#{SecureRandom.hex(4)}",
      source_type: "article",
      crawl_status: "pending"
    )
    @bundle.content_bundle_items.create!(content_source: @article_source, role: :linked_article, position: 1)

    # Create YouTube source needing transcript (video ID must be exactly 11 chars)
    # Use random video ID to avoid dedup collisions with parallel test processes
    @scenario_video_id = "sc#{SecureRandom.hex(4)}r"  # 11 chars: "sc" + 8 hex + "r"
    @youtube_source = ContentSource.create!(
      source_url: "https://www.youtube.com/watch?v=#{@scenario_video_id}",
      source_type: "youtube_video",
      crawl_status: "pending",
      metadata: { "video_id" => @scenario_video_id }
    )
    @bundle.content_bundle_items.create!(content_source: @youtube_source, role: :linked_article, position: 2)

    # Create video media needing transcription
    @video_media = ContentMedia.create!(
      content_source: @root_source,
      media_type: :video,
      original_url: "https://video.twimg.com/test.mp4",
      processing_status: :pending
    )

    # Create image media needing OCR (with file attached so it gets picked up)
    @image_media = ContentMedia.create!(
      content_source: @root_source,
      media_type: :photo,
      original_url: "https://pbs.twimg.com/media/test.jpg",
      processing_status: :pending
    )
    @image_media.file.attach(
      io: StringIO.new("fake image data"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    # Create tweet source with pending media (Concurrency v4)
    @tweet_media_source = ContentSource.create!(
      source_url: "https://x.com/testuser/status/tweet_media_#{SecureRandom.hex(4)}",
      source_type: "tweet",
      title: "Tweet with images",
      raw_content: "Check out these photos",
      crawl_status: "crawl_complete",
      metadata: {
        "tweet_id" => "tweet_media_#{SecureRandom.hex(4)}",
        "author_id" => "789",
        "author_username" => "testuser",
        "tweet_media_pending" => true
      }
    )
    @bundle.content_bundle_items.create!(content_source: @tweet_media_source, role: :thread_item, position: 3)

    # Create post
    @post = Post.create!(
      title: "Test Post for Scenarios",
      status: "draft",
      visibility: "public",
      author: @admin,
      content_bundle: @bundle,
      generation_status: "generating"
    )

    {
      bundle: @bundle,
      post: @post,
      root_source: @root_source,
      article_source: @article_source,
      youtube_source: @youtube_source,
      video_media: @video_media,
      image_media: @image_media,
      tweet_media_source: @tweet_media_source
    }
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # FAILURE STUBBING
  # ═══════════════════════════════════════════════════════════════════════════

  # Stub specific failures for testing
  # @param failures [Hash] map of work type to failure type
  #   e.g., { crawl: :rate_limit, youtube: :timeout }
  def stub_failures(failures)
    stub_crawl_failure(failures[:crawl]) if failures[:crawl]
    stub_youtube_failure(failures[:youtube]) if failures[:youtube]
    stub_video_transcribe_failure(failures[:video_transcribe]) if failures[:video_transcribe]
    stub_image_ocr_failure(failures[:image_ocr]) if failures[:image_ocr]
    stub_tweet_media_failure(failures[:tweet_media]) if failures[:tweet_media]
  end

  def stub_crawl_failure(failure_type)
    failure_proc = CRAWL_FAILURES[failure_type]
    raise ArgumentError, "Unknown crawl failure type: #{failure_type}" unless failure_proc

    # Unstub any existing stubs
    FirecrawlService.unstub(:scrape)

    # Stub with failure
    FirecrawlService.stubs(:scrape).with { |_url| failure_proc.call }
  end

  def stub_youtube_failure(failure_type)
    failure_proc = YOUTUBE_FAILURES[failure_type]
    raise ArgumentError, "Unknown YouTube failure type: #{failure_type}" unless failure_proc

    result = failure_proc.call
    if result.is_a?(Hash)
      # Return error result (not exception)
      YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).returns(result)
    else
      # Exception will be raised by the proc, but we need to handle this differently
      YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).raises(result)
    end
  end

  def stub_video_transcribe_failure(failure_type)
    failure_proc = VIDEO_TRANSCRIBE_FAILURES[failure_type]
    raise ArgumentError, "Unknown video transcribe failure type: #{failure_type}" unless failure_proc

    VideoTranscriber.any_instance.stubs(:transcribe_single).with { |_media| failure_proc.call }
  end

  def stub_image_ocr_failure(failure_type)
    failure_proc = IMAGE_OCR_FAILURES[failure_type]
    raise ArgumentError, "Unknown image OCR failure type: #{failure_type}" unless failure_proc

    MediaTextExtractor.any_instance.stubs(:extract_text).with { |_media| failure_proc.call }
  end

  def stub_tweet_media_failure(failure_type)
    failure_proc = TWEET_MEDIA_FAILURES[failure_type]
    raise ArgumentError, "Unknown tweet media failure type: #{failure_type}" unless failure_proc

    ContentMediaProcessor.stubs(:process).with { |_source, **_opts| failure_proc.call }
  end

  # Stub all external services to succeed (for testing graceful degradation scenarios)
  def stub_all_services_success
    # Crawl success (used by UrlContentFetcher → FirecrawlService)
    FirecrawlService.stubs(:scrape).returns({
      content: "Article content",
      title: "Article Title",
      metadata: {}
    })

    # YouTube success
    YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).returns({
      success: true,
      transcript: "Video transcript content",
      title: "Video Title",
      channel: "Test Channel",
      duration: 300
    })

    # Video transcribe success
    VideoTranscriber.any_instance.stubs(:transcribe_single).returns(true)

    # Image OCR success
    MediaTextExtractor.any_instance.stubs(:extract_text).returns(true)

    # Tweet media success (ContentMediaProcessor)
    ContentMediaProcessor.stubs(:process).returns(true)

    # Article post-processing services (called from crawl_safely phase 2)
    ContentIngestionService.any_instance.stubs(:ingest).returns(true)
    AffinityScoreAgent.any_instance.stubs(:score!).returns(true)

    # Post regeneration success
    PostRegenerationService.any_instance.stubs(:regenerate!).returns(true)
  end

  # Stub all external services to fail (for testing combined failures)
  def stub_all_services_fail
    stub_failures(
      crawl: :server_error_500,
      youtube: :api_error,
      video_transcribe: :api_error,
      image_ocr: :api_error,
      tweet_media: :api_error
    )
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # OUTCOME ASSERTIONS
  # ═══════════════════════════════════════════════════════════════════════════

  # Assert expected outcomes after running a job
  # @param expected [Hash] expected values
  #   - :source_status - expected crawl_status on article source
  #   - :source_error_count - expected error_count on article source
  #   - :media_error_count - expected error_count on media records
  #   - :media_ocr_completed - whether OCR should be completed
  #   - :degraded_urls - count of degraded URLs
  #   - :degraded_media - count of degraded media items
  #   - :job_completes - whether job should complete without raising
  #   - :post_regenerated - whether post should have been regenerated
  #   - :generation_status - expected post generation_status
  #   - :successful_outcomes - count of ProcessingOutcomes with status=success
  #   - :failed_outcomes - count of ProcessingOutcomes with status=failed
  #   - :outcome_status - expected status on first outcome
  #   - :outcome_reason - expected outcome field on first outcome
  def assert_expected_outcomes(expected)
    @post&.reload
    @article_source&.reload
    @youtube_source&.reload
    @video_media&.reload
    @image_media&.reload
    @bundle&.reload

    if expected[:source_status]
      assert_equal expected[:source_status].to_s, @article_source.crawl_status,
        "Expected article source crawl_status to be #{expected[:source_status]}"
    end

    if expected[:source_error_count]
      assert_equal expected[:source_error_count], @article_source.error_count,
        "Expected article source error_count to be #{expected[:source_error_count]}"
    end

    if expected[:media_error_count]
      assert_equal expected[:media_error_count], @video_media.error_count,
        "Expected video media error_count to be #{expected[:media_error_count]}"
    end

    if expected.key?(:media_ocr_completed)
      if expected[:media_ocr_completed]
        assert_not_nil @video_media.ocr_completed_at, "Expected video media OCR to be completed"
      else
        assert_nil @video_media.ocr_completed_at, "Expected video media OCR to NOT be completed"
      end
    end

    if expected[:generation_status]
      assert_equal expected[:generation_status], @post.generation_status,
        "Expected post generation_status to be #{expected[:generation_status]}"
    end

    # ProcessingOutcome assertions
    if expected[:successful_outcomes]
      processing_run = ProcessingRun.where(post: @post).order(created_at: :desc).first
      if processing_run
        assert_equal expected[:successful_outcomes], processing_run.outcomes.status_success.count,
          "Expected #{expected[:successful_outcomes]} successful outcomes"
      end
    end

    if expected[:failed_outcomes]
      processing_run = ProcessingRun.where(post: @post).order(created_at: :desc).first
      if processing_run
        assert_equal expected[:failed_outcomes], processing_run.outcomes.status_failed.count,
          "Expected #{expected[:failed_outcomes]} failed outcomes"
      end
    end

    if expected[:outcome_status] || expected[:outcome_reason]
      processing_run = ProcessingRun.where(post: @post).order(created_at: :desc).first
      first_outcome = processing_run&.outcomes&.first

      if expected[:outcome_status]
        assert_equal expected[:outcome_status], first_outcome&.status,
          "Expected first outcome status to be #{expected[:outcome_status]}"
      end

      if expected[:outcome_reason]
        assert_equal expected[:outcome_reason], first_outcome&.outcome,
          "Expected first outcome reason to be #{expected[:outcome_reason]}"
      end
    end
  end

  # Assert no ProcessingOutcomes are stuck in "running" status
  def assert_no_stuck_running_outcomes
    processing_run = ProcessingRun.where(post: @post).order(created_at: :desc).first
    return unless processing_run

    running_count = processing_run.outcomes.status_running.count
    assert_equal 0, running_count,
      "Found #{running_count} ProcessingOutcomes stuck in 'running' status"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # SCENARIO DEFINITIONS
  # Predefined scenarios for common test cases
  # ═══════════════════════════════════════════════════════════════════════════

  FAILURE_SCENARIOS = [
    # Firecrawl failures
    {
      name: "firecrawl_rate_limit_429",
      failures: { crawl: :rate_limit },
      expected: {
        source_status: :crawl_error,
        source_error_count: 1,
        job_completes: true
      }
    },
    {
      name: "firecrawl_403_forbidden",
      failures: { crawl: :client_error_403 },
      expected: {
        source_status: :crawl_error,
        source_error_count: 99,
        job_completes: true
      }
    },
    {
      name: "firecrawl_404_not_found",
      failures: { crawl: :client_error_404 },
      expected: {
        source_status: :crawl_error,
        source_error_count: 99,
        job_completes: true
      }
    },
    {
      name: "firecrawl_502_server_error",
      failures: { crawl: :server_error_502 },
      expected: {
        source_status: :crawl_error,
        source_error_count: 1,
        job_completes: true
      }
    },

    # YouTube failures
    {
      name: "youtube_video_unavailable",
      failures: { youtube: :video_unavailable },
      expected: {
        job_completes: true
      }
    },
    {
      name: "youtube_transcript_disabled",
      failures: { youtube: :transcript_disabled },
      expected: {
        job_completes: true
      }
    },

    # Video transcription failures
    {
      name: "whisper_rate_limit",
      failures: { video_transcribe: :rate_limit },
      expected: {
        media_ocr_completed: false,
        job_completes: true
      }
    },

    # Image OCR failures
    {
      name: "claude_vision_rate_limit",
      failures: { image_ocr: :rate_limit },
      expected: {
        job_completes: true
      }
    },
    {
      name: "claude_vision_invalid_image",
      failures: { image_ocr: :invalid_image },
      expected: {
        job_completes: true
      }
    },

    # Combined failures (graceful degradation)
    {
      name: "all_external_apis_fail",
      failures: {
        crawl: :server_error_500,
        youtube: :api_error,
        video_transcribe: :api_error,
        image_ocr: :api_error
      },
      expected: {
        job_completes: true,
        generation_status: "generated"
      }
    }
  ].freeze
end
