require "test_helper"

# Unit tests for ParallelContentProcessor: error handling, process_with_timeout outcomes, tweet media, crawl post-processing
class ParallelContentProcessorErrorsTest < ActiveSupport::TestCase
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
  # process_with_timeout OUTCOME TESTS
  # ═══════════════════════════════════════════════════════════════════════════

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
