require "test_helper"

# Unit tests for the ParallelContentProcessor concern
# Tests parallel execution, timeouts, error handling, and SYNCHRONOUS_MODE
class ParallelContentProcessorTest < ActiveSupport::TestCase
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
  # PARALLEL PROCESSING TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "run_parallel_io processes all pending work" do
    stub_all_services_success

    @processor.run_parallel_io(bundle: @bundle)

    @article_source.reload
    @youtube_source.reload

    # Article should be marked as crawl complete (or at least attempted)
    # The stub returns success data
    assert @article_source.crawl_status != "pending" || @article_source.error_count > 0,
      "Article should have been processed"
  end

  test "run_parallel_io respects MAX_PARALLEL_PASSES limit" do
    # Stub to always create new pending work (simulating infinite loop)
    stub_all_services_success
    @processor.stubs(:collect_all_pending_work).returns(
      [{ type: :crawl, record: @article_source }]
    )

    # Should stop after MAX_PARALLEL_PASSES
    # Note: current_pass is set at start of iteration, so when we break on
    # pass > MAX, the value is MAX+1 (6 when MAX=5)
    @processor.run_parallel_io(bundle: @bundle)

    assert_operator @processor.current_pass, :<=, ParallelContentProcessor::MAX_PARALLEL_PASSES + 1,
      "Should stop at or shortly after MAX_PARALLEL_PASSES"
    assert_operator @processor.current_pass, :>=, ParallelContentProcessor::MAX_PARALLEL_PASSES,
      "Should have reached MAX_PARALLEL_PASSES"
  end

  test "run_parallel_io stops when no time remaining" do
    stub_all_services_success

    # Set job start time to way in the past (simulate nearly expired timeout)
    @processor.job_start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC) - 14.minutes.to_i

    @processor.run_parallel_io(bundle: @bundle, overall_timeout: 15.minutes)

    # Should have stopped early due to time constraint
    assert_operator @processor.current_pass, :<=, 1
  end

  test "batch wait raises Timeout::Error when futures exceed remaining time" do
    # Set job_start_time far in the past so remaining time is minimal
    @processor.job_start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC) - 14.minutes.to_i

    # Create work that will hang (sleep longer than remaining time)
    hanging_work = [{ type: :crawl, record: @article_source }]
    @processor.stubs(:process_work_item).with do |work|
      sleep 120  # Sleep longer than the 30s minimum wait
    end

    # Should raise Timeout::Error because remaining time is ~1 minute
    # but the minimum wait floor is 30 seconds
    assert_raises(Timeout::Error) do
      @processor.process_batches(hanging_work, overall_timeout: 15.minutes)
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # SYNCHRONOUS_MODE TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "SYNCHRONOUS_MODE processes items one at a time" do
    ENV['SYNCHRONOUS_MODE'] = 'true'
    stub_all_services_success

    # Track processing order
    processed_items = []
    @processor.define_singleton_method(:process_work_item) do |work|
      processed_items << work[:type]
    end

    @processor.run_parallel_io(bundle: @bundle)

    # Verify items were processed (order doesn't matter for this test,
    # but they should all be processed)
    assert processed_items.any?, "Items should have been processed"
  end

  test "SYNCHRONOUS_MODE logs correctly" do
    ENV['SYNCHRONOUS_MODE'] = 'true'
    stub_all_services_success

    # Capture log output
    logs = []
    @processor.define_singleton_method(:pio_log) do |msg, **opts|
      logs << msg
    end

    @processor.run_parallel_io(bundle: @bundle)

    assert logs.any? { |l| l.include?("SYNCHRONOUS MODE") },
      "Should log that synchronous mode is active"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # TIMEOUT HANDLING TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "process_with_timeout marks outcome as failed on timeout" do
    work = { type: :crawl, record: @article_source }

    # Stub to timeout
    @processor.stubs(:process_work_item).raises(Timeout::Error, "execution expired")

    # Create a processing run for outcome tracking
    processing_run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      post: @post,
      content_bundle: @bundle,
      job_type: "TestProcessor"
    )
    @processor.processing_run = processing_run

    @processor.process_with_timeout(work)

    # Find the outcome
    outcome = processing_run.outcomes.last
    assert_not_nil outcome, "Should have created an outcome record"
    assert_equal "failed", outcome.status, "Outcome status should be failed"
    assert_equal "timeout", outcome.outcome, "Outcome reason should be timeout"
  end

  test "process_with_timeout marks outcome as success on completion" do
    work = { type: :crawl, record: @article_source }

    # Stub to succeed
    stub_all_services_success

    # Create a processing run for outcome tracking
    processing_run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      post: @post,
      content_bundle: @bundle,
      job_type: "TestProcessor"
    )
    @processor.processing_run = processing_run

    @processor.process_with_timeout(work)

    # Find the outcome
    outcome = processing_run.outcomes.last
    assert_not_nil outcome, "Should have created an outcome record"
    assert_equal "success", outcome.status, "Outcome status should be success"
  end

  test "process_with_timeout ensure block cleans up stuck running status" do
    work = { type: :crawl, record: @article_source }

    # Create a processing run
    processing_run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      post: @post,
      content_bundle: @bundle,
      job_type: "TestProcessor"
    )
    @processor.processing_run = processing_run

    # Create the outcome record directly in DB with "running" status
    mock_outcome = ProcessingOutcome.create!(
      processing_run: processing_run,
      operation_type: "crawl",
      service_name: "firecrawl",
      target_url: "https://example.com",
      status: "running",
      outcome: "success",
      started_at: Time.current
    )

    @processor.stubs(:create_outcome_record).returns(mock_outcome)
    @processor.stubs(:process_work_item).returns(true)

    # Track update! calls to simulate first one failing (the success update)
    # then second one succeeding (the ensure cleanup)
    update_count = 0
    mock_outcome.define_singleton_method(:update!) do |attrs|
      update_count += 1
      if update_count == 1
        # First call (success update) - silently fail by not actually updating
        true
      else
        # Second call (ensure cleanup) - let it work normally
        super(**attrs)
      end
    end

    @processor.process_with_timeout(work)

    # The ensure block should have caught the still-running outcome and fixed it
    # Fetch fresh from DB to get actual persisted state
    outcome_from_db = ProcessingOutcome.find(mock_outcome.id)
    assert_equal "failed", outcome_from_db.status, "Ensure block should mark stuck outcome as failed"
    assert_equal "unknown_failure", outcome_from_db.outcome, "Should have unknown_failure outcome"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # ERROR HANDLING TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "process_with_timeout handles generic errors without crashing" do
    work = { type: :crawl, record: @article_source }

    # Stub to raise generic error
    @processor.stubs(:process_work_item).raises(StandardError, "Something went wrong")

    processing_run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      post: @post,
      content_bundle: @bundle,
      job_type: "TestProcessor"
    )
    @processor.processing_run = processing_run

    # Should NOT raise - errors are caught
    assert_nothing_raised do
      @processor.process_with_timeout(work)
    end

    # Outcome should be failed
    outcome = processing_run.outcomes.last
    assert_equal "failed", outcome.status
    assert_equal "api_error", outcome.outcome
  end

  test "crawl_safely handles RateLimitError correctly and re-raises for ProcessingOutcome" do
    stub_crawl_failure(:rate_limit)

    # Record initial error count
    initial_error_count = @article_source.error_count

    # Should raise so ProcessingOutcome can track it
    error = assert_raises(FirecrawlService::RateLimitError) do
      @processor.crawl_safely(@article_source)
    end
    assert_includes error.message, "Rate limited"

    @article_source.reload
    assert_operator @article_source.error_count, :>, initial_error_count, "Error count should be incremented"
    assert_includes @article_source.last_error.to_s, "Rate limited"
  end

  test "crawl_safely handles ClientError as permanent failure and re-raises" do
    stub_crawl_failure(:client_error_403)

    # Should raise so ProcessingOutcome can track it
    assert_raises(FirecrawlService::ClientError) do
      @processor.crawl_safely(@article_source)
    end

    @article_source.reload
    assert_equal "crawl_error", @article_source.crawl_status
    assert_equal 99, @article_source.error_count, "Client errors should max out error count"
  end

  test "crawl_safely handles ServerError as transient failure and re-raises" do
    stub_crawl_failure(:server_error_502)

    initial_error_count = @article_source.error_count

    # Should raise so ProcessingOutcome can track it
    assert_raises(FirecrawlService::ServerError) do
      @processor.crawl_safely(@article_source)
    end

    @article_source.reload
    assert_equal "crawl_error", @article_source.crawl_status
    assert_operator @article_source.error_count, :>, initial_error_count, "Server errors should increment error count"
    # Unlike client errors (which set to 99), server errors just increment
    assert_operator @article_source.error_count, :<, 99, "Server errors should NOT max out error count"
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

  test "process_with_timeout updates outcome to success on completion" do
    work = { type: :crawl, record: @article_source }

    processing_run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      post: @post,
      content_bundle: @bundle,
      job_type: "TestProcessor"
    )
    @processor.processing_run = processing_run

    # Stub successful processing
    @processor.stubs(:process_work_item).returns(true)

    @processor.process_with_timeout(work)

    outcome = processing_run.outcomes.last
    assert_equal "success", outcome.status
    assert_equal "success", outcome.outcome
  end

  test "process_with_timeout updates outcome to failed with correct error type" do
    work = { type: :crawl, record: @article_source }

    processing_run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      post: @post,
      content_bundle: @bundle,
      job_type: "TestProcessor"
    )
    @processor.processing_run = processing_run

    # Stub to raise a rate limit error
    @processor.stubs(:process_work_item).raises(FirecrawlService::RateLimitError, "Rate limited")

    @processor.process_with_timeout(work)

    outcome = processing_run.outcomes.last
    assert_equal "failed", outcome.status
    assert_equal "rate_limited", outcome.outcome
    assert_equal "FirecrawlService::RateLimitError", outcome.error_class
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

  # ═══════════════════════════════════════════════════════════════════════════
  # TWEET MEDIA SAFELY TESTS (decision 11A)
  # ═══════════════════════════════════════════════════════════════════════════

  test "tweet_media_safely processes media and clears flag" do
    # Create an XPost with raw_api_response containing _media_includes
    x_post = XPost.create!(
      tweet_id: @tweet_media_source.metadata["tweet_id"],
      x_account: x_accounts(:garrytan),
      author_username: "testuser",
      text: "Check out these photos",
      raw_api_response: {
        "id" => @tweet_media_source.metadata["tweet_id"],
        "text" => "Check out these photos",
        "attachments" => { "media_keys" => ["media_1"] },
        "_media_includes" => [
          { "media_key" => "media_1", "type" => "photo", "url" => "https://pbs.twimg.com/media/test.jpg" }
        ]
      },
      tweeted_at: Time.current
    )

    # Stub ContentMediaProcessor to succeed
    ContentMediaProcessor.stubs(:process).returns(true)

    assert @tweet_media_source.metadata["tweet_media_pending"].present?, "Precondition: flag should be set"

    @processor.tweet_media_safely(@tweet_media_source)

    @tweet_media_source.reload
    assert_nil @tweet_media_source.metadata["tweet_media_pending"], "Flag should be cleared after processing"
  end

  test "tweet_media_safely skips when XPost not found" do
    # No XPost exists for this tweet_id — flag should be cleared, no crash
    assert_nothing_raised do
      @processor.tweet_media_safely(@tweet_media_source)
    end

    @tweet_media_source.reload
    assert_nil @tweet_media_source.metadata["tweet_media_pending"], "Flag should be cleared even when XPost not found"
  end

  test "tweet_media_safely skips when no _media_includes" do
    # Create XPost without _media_includes
    XPost.create!(
      tweet_id: @tweet_media_source.metadata["tweet_id"],
      x_account: x_accounts(:garrytan),
      author_username: "testuser",
      text: "No media here",
      raw_api_response: { "id" => @tweet_media_source.metadata["tweet_id"], "text" => "No media here" },
      tweeted_at: Time.current
    )

    @processor.tweet_media_safely(@tweet_media_source)

    @tweet_media_source.reload
    assert_nil @tweet_media_source.metadata["tweet_media_pending"], "Flag should be cleared when no media includes"
  end

  test "tweet_media_safely re-raises on ContentMediaProcessor error" do
    x_post = XPost.create!(
      tweet_id: @tweet_media_source.metadata["tweet_id"],
      x_account: x_accounts(:garrytan),
      author_username: "testuser",
      text: "Check out these photos",
      raw_api_response: {
        "id" => @tweet_media_source.metadata["tweet_id"],
        "_media_includes" => [{ "media_key" => "m1", "type" => "photo", "url" => "https://example.com/img.jpg" }]
      },
      tweeted_at: Time.current
    )

    ContentMediaProcessor.stubs(:process).raises(StandardError, "Processing failed")

    error = assert_raises(StandardError) do
      @processor.tweet_media_safely(@tweet_media_source)
    end
    assert_equal "Processing failed", error.message

    @tweet_media_source.reload
    assert_operator @tweet_media_source.error_count, :>, 0, "Error count should be incremented"
  end

  test "tweet_media_safely is idempotent when media already exists" do
    x_post = XPost.create!(
      tweet_id: @tweet_media_source.metadata["tweet_id"],
      x_account: x_accounts(:garrytan),
      author_username: "testuser",
      text: "Check out these photos",
      raw_api_response: {
        "id" => @tweet_media_source.metadata["tweet_id"],
        "_media_includes" => [{ "media_key" => "m1", "type" => "photo", "url" => "https://example.com/img.jpg" }]
      },
      tweeted_at: Time.current
    )

    # Pre-create media (simulates already processed)
    @tweet_media_source.content_media.create!(
      media_type: :photo,
      original_url: "https://example.com/img.jpg",
      processing_status: :complete
    )

    # ContentMediaProcessor should NOT be called
    ContentMediaProcessor.expects(:process).never

    @processor.tweet_media_safely(@tweet_media_source)

    @tweet_media_source.reload
    assert_nil @tweet_media_source.metadata["tweet_media_pending"], "Flag should be cleared"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # CRAWL SAFELY POST-PROCESSING TESTS (decision 12A)
  # ═══════════════════════════════════════════════════════════════════════════

  test "crawl_safely runs post-processing for articles" do
    # Stub successful crawl
    UrlContentFetcher.stubs(:fetch).with do |url, **opts|
      opts[:source].update!(crawl_status: "crawl_complete", raw_content: "Article content", title: "Test Article")
      true
    end

    # Expect post-processing services to be called
    ContentIngestionService.any_instance.expects(:ingest).once
    ContentMediaProcessor.expects(:process).once
    AffinityScoreAgent.any_instance.expects(:score!).once

    @processor.crawl_safely(@article_source)

    @article_source.reload
    assert_equal "crawl_complete", @article_source.crawl_status
  end

  test "collect_all_pending_work includes social media sources" do
    # Create an Instagram source in the bundle
    instagram_source = ContentSource.create!(
      source_url: "https://instagram.com/p/TestSocialMedia#{SecureRandom.hex(4)}",
      source_type: "instagram_post",
      crawl_status: "pending"
    )
    @bundle.content_bundle_items.create!(content_source: instagram_source, role: :linked_article, position: 10)

    work = @processor.collect_all_pending_work(@bundle)
    crawl_records = work.select { |w| w[:type] == :crawl }.map { |w| w[:record] }
    assert_includes crawl_records, instagram_source, "Should find pending social media source for crawl"
  end

  test "crawl_safely runs post-processing for social media" do
    # Create an Instagram source
    ig_source = ContentSource.create!(
      source_url: "https://instagram.com/p/PostProcess#{SecureRandom.hex(4)}",
      source_type: "instagram_post",
      crawl_status: "pending"
    )

    # Stub successful crawl
    UrlContentFetcher.stubs(:fetch).with do |url, **opts|
      opts[:source].update!(crawl_status: "crawl_complete", raw_content: "Caption text", title: "IG Post")
      true
    end

    # Expect ingestion + affinity scoring, but NOT ContentMediaProcessor
    # (already called by UrlContentFetcher.fetch_social_media via process_social_media_thumbnail)
    ContentIngestionService.any_instance.expects(:ingest).once
    AffinityScoreAgent.any_instance.expects(:score!).once

    @processor.crawl_safely(ig_source)

    ig_source.reload
    assert_equal "crawl_complete", ig_source.crawl_status
  end

  test "crawl_safely skips post-processing for non-articles" do
    # Use YouTube source (not an article)
    UrlContentFetcher.stubs(:fetch).with do |url, **opts|
      opts[:source].update!(crawl_status: "crawl_complete", raw_content: "Transcript")
      true
    end

    # Post-processing services should NOT be called
    ContentIngestionService.any_instance.expects(:ingest).never
    ContentMediaProcessor.expects(:process).never
    AffinityScoreAgent.any_instance.expects(:score!).never

    @processor.crawl_safely(@youtube_source)

    @youtube_source.reload
    assert_equal "crawl_complete", @youtube_source.crawl_status
  end

  test "crawl_safely fetch error stops before post-processing" do
    # Stub crawl to raise
    UrlContentFetcher.stubs(:fetch).raises(StandardError, "Fetch failed")

    # Post-processing should never be reached
    ContentIngestionService.any_instance.expects(:ingest).never
    ContentMediaProcessor.expects(:process).never
    AffinityScoreAgent.any_instance.expects(:score!).never

    assert_raises(StandardError) do
      @processor.crawl_safely(@article_source)
    end
  end

  test "crawl_safely post-process error preserves crawl_complete status" do
    # Stub successful crawl
    UrlContentFetcher.stubs(:fetch).with do |url, **opts|
      opts[:source].update!(crawl_status: "crawl_complete", raw_content: "Article content")
      true
    end

    # Stub post-processing to fail
    ContentIngestionService.any_instance.stubs(:ingest).raises(StandardError, "Ingest failed")

    # Should NOT raise (post-process errors are caught, decision 5A)
    assert_nothing_raised do
      @processor.crawl_safely(@article_source)
    end

    @article_source.reload
    # crawl_status should still be crawl_complete (not reset to crawl_error)
    assert_equal "crawl_complete", @article_source.crawl_status, "Crawl status should be preserved"
    assert_includes @article_source.last_error.to_s, "post_process", "Should record post-process error"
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
