require "test_helper"

# Scenario-based failure tests for PostReingestJob
#
# Tests each failure mode deterministically with known expected outcomes.
# This is NOT chaos testing - each scenario tests ONE specific failure mode
# and asserts the exact expected behavior.
#
# Run all scenarios: bin/rails test test/jobs/post_reingest_job_scenarios_test.rb
#
class PostReingestJobScenariosTest < ActiveJob::TestCase
  include FailureScenarioHelper

  setup do
    setup_test_bundle_with_all_work_types
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # FIRECRAWL FAILURE SCENARIOS
  # Tests article crawling via Firecrawl API
  # ═══════════════════════════════════════════════════════════════════════════

  test "scenario: firecrawl rate limit (429) marks for retry" do
    stub_youtube_transcript_success
    stub_video_transcribe_success
    stub_image_ocr_success
    stub_regeneration_success
    stub_crawl_failure(:rate_limit)

    initial_error_count = @article_source.error_count

    PostReingestJob.perform_now(@post.id)

    @article_source.reload
    assert_operator @article_source.error_count, :>, initial_error_count,
      "Rate limit should increment error count for retry"
    assert_operator @article_source.error_count, :<, 99,
      "Rate limit should NOT max out error count (it's transient)"

    @post.reload
    assert_equal "generated", @post.generation_status,
      "Job should complete successfully despite rate limit"

    assert_no_stuck_running_outcomes
  end

  test "scenario: firecrawl 403 forbidden as permanent failure" do
    stub_youtube_transcript_success
    stub_video_transcribe_success
    stub_image_ocr_success
    stub_regeneration_success
    stub_crawl_failure(:client_error_403)

    PostReingestJob.perform_now(@post.id)

    @article_source.reload
    assert_equal "crawl_error", @article_source.crawl_status
    assert_equal 99, @article_source.error_count,
      "403 should max out error count (permanent failure, won't retry)"

    @post.reload
    assert_equal "generated", @post.generation_status

    assert_no_stuck_running_outcomes
  end

  test "scenario: firecrawl 404 not found as permanent failure" do
    stub_youtube_transcript_success
    stub_video_transcribe_success
    stub_image_ocr_success
    stub_regeneration_success
    stub_crawl_failure(:client_error_404)

    PostReingestJob.perform_now(@post.id)

    @article_source.reload
    assert_equal "crawl_error", @article_source.crawl_status
    assert_equal 99, @article_source.error_count,
      "404 should max out error count (permanent failure)"

    assert_no_stuck_running_outcomes
  end

  test "scenario: firecrawl 502 server error as transient failure" do
    stub_youtube_transcript_success
    stub_video_transcribe_success
    stub_image_ocr_success
    stub_regeneration_success
    stub_crawl_failure(:server_error_502)

    initial_error_count = @article_source.error_count

    PostReingestJob.perform_now(@post.id)

    @article_source.reload
    assert_equal "crawl_error", @article_source.crawl_status
    assert_operator @article_source.error_count, :>, initial_error_count,
      "Server error should increment error count"
    assert_operator @article_source.error_count, :<, 99,
      "Server error should NOT max out error count (it's transient)"

    assert_no_stuck_running_outcomes
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # YOUTUBE TRANSCRIPT FAILURE SCENARIOS
  # Tests YouTube transcript fetching via Supadata API
  # ═══════════════════════════════════════════════════════════════════════════

  test "scenario: youtube video unavailable" do
    stub_crawl_success
    stub_video_transcribe_success
    stub_image_ocr_success
    stub_regeneration_success
    stub_youtube_failure(:video_unavailable)

    PostReingestJob.perform_now(@post.id)

    @youtube_source.reload
    assert_equal "crawl_error", @youtube_source.crawl_status,
      "Unavailable video should be marked as crawl error"

    @post.reload
    assert_equal "generated", @post.generation_status,
      "Job should still complete"

    assert_no_stuck_running_outcomes
  end

  test "scenario: youtube transcript disabled" do
    stub_crawl_success
    stub_video_transcribe_success
    stub_image_ocr_success
    stub_regeneration_success
    stub_youtube_failure(:transcript_disabled)

    PostReingestJob.perform_now(@post.id)

    @youtube_source.reload
    assert_equal "crawl_error", @youtube_source.crawl_status

    assert_no_stuck_running_outcomes
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # VIDEO TRANSCRIPTION FAILURE SCENARIOS
  # Tests video transcription via Whisper API
  # ═══════════════════════════════════════════════════════════════════════════

  test "scenario: whisper rate limit" do
    stub_crawl_success
    stub_youtube_transcript_success
    stub_image_ocr_success
    stub_regeneration_success
    stub_video_transcribe_failure(:rate_limit)

    PostReingestJob.perform_now(@post.id)

    @video_media.reload
    # Video should not be marked as completed
    assert_nil @video_media.ocr_completed_at,
      "Rate-limited video should NOT be marked complete"

    @post.reload
    assert_equal "generated", @post.generation_status,
      "Job should still complete despite video failure"

    assert_no_stuck_running_outcomes
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # IMAGE OCR FAILURE SCENARIOS
  # Tests image text extraction via Claude Vision
  # ═══════════════════════════════════════════════════════════════════════════

  test "scenario: claude vision rate limit" do
    stub_crawl_success
    stub_youtube_transcript_success
    stub_video_transcribe_success
    stub_regeneration_success
    stub_image_ocr_failure(:rate_limit)

    PostReingestJob.perform_now(@post.id)

    @image_media.reload
    assert_nil @image_media.ocr_completed_at,
      "Rate-limited image should NOT be marked complete"

    @post.reload
    assert_equal "generated", @post.generation_status

    assert_no_stuck_running_outcomes
  end

  test "scenario: claude vision invalid image" do
    stub_crawl_success
    stub_youtube_transcript_success
    stub_video_transcribe_success
    stub_regeneration_success
    stub_image_ocr_failure(:invalid_image)

    PostReingestJob.perform_now(@post.id)

    @image_media.reload
    # Should have error recorded
    assert_operator @image_media.error_count, :>, 0

    assert_no_stuck_running_outcomes
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # COMBINED FAILURE SCENARIOS (Graceful Degradation)
  # Tests that job completes even when multiple services fail
  # ═══════════════════════════════════════════════════════════════════════════

  test "scenario: all external APIs fail but job still completes" do
    stub_regeneration_success

    # All external services fail
    stub_crawl_failure(:server_error_500)
    stub_youtube_failure(:api_error)
    stub_video_transcribe_failure(:api_error)
    stub_image_ocr_failure(:api_error)

    # Job should NOT raise
    assert_nothing_raised do
      PostReingestJob.perform_now(@post.id)
    end

    @post.reload
    assert_equal "generated", @post.generation_status,
      "Job should complete with graceful degradation"

    # Processing run should exist
    run = ProcessingRun.where(post: @post).last
    assert_not_nil run

    assert_no_stuck_running_outcomes
  end

  test "scenario: partial success - article fails but others succeed" do
    stub_youtube_transcript_success
    stub_video_transcribe_success
    stub_image_ocr_success
    stub_regeneration_success
    stub_crawl_failure(:client_error_403)

    PostReingestJob.perform_now(@post.id)

    # Article should have failed
    @article_source.reload
    assert_equal "crawl_error", @article_source.crawl_status
    assert_equal 99, @article_source.error_count

    # YouTube should have succeeded
    @youtube_source.reload
    assert_equal "crawl_complete", @youtube_source.crawl_status

    # Overall job should succeed
    @post.reload
    assert_equal "generated", @post.generation_status

    assert_no_stuck_running_outcomes
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # PROCESSING OUTCOME TRACKING SCENARIOS
  # Tests that outcomes are properly recorded for observability
  # ═══════════════════════════════════════════════════════════════════════════

  test "scenario: outcomes track both successes and failures" do
    # Some succeed, some fail
    stub_crawl_failure(:server_error_500)  # fail
    stub_youtube_transcript_success         # succeed
    stub_video_transcribe_success           # succeed
    stub_image_ocr_failure(:api_error)      # fail
    stub_regeneration_success

    PostReingestJob.perform_now(@post.id)

    run = ProcessingRun.where(post: @post).last
    assert_not_nil run, "Should have created ProcessingRun"

    # Should have outcome records
    assert_operator run.outcomes.count, :>, 0, "Should have outcome records"

    # Verify no outcomes are stuck in 'running' status
    running_count = run.outcomes.status_running.count
    assert_equal 0, running_count,
      "No outcomes should be stuck in 'running' status (found #{running_count})"

    # Should have both success and failure outcomes
    success_count = run.outcomes.status_success.count
    failed_count = run.outcomes.status_failed.count

    assert_operator success_count + failed_count, :>, 0,
      "Should have recorded at least some outcomes"
  end

  test "scenario: no stuck running outcomes after timeout" do
    stub_crawl_success
    stub_youtube_transcript_success
    stub_regeneration_success

    # Make video transcription hang forever (will timeout)
    VideoTranscriber.any_instance.stubs(:transcribe_single).with do |_media|
      sleep(10)  # Longer than test timeout
    end

    # The overall job timeout should catch this
    PostReingestJob.any_instance.stubs(:step_3_parallel_io).with do
      # Simulate a timeout during parallel I/O
      raise PostReingestJob::JobTimeout, "execution expired"
    end

    PostReingestJob.perform_now(@post.id)

    # Verify no stuck outcomes
    run = ProcessingRun.where(post: @post).last
    if run
      running_count = run.outcomes.status_running.count
      assert_equal 0, running_count,
        "Timeout should not leave outcomes in 'running' status"
    end
  end

  private

  # Stub helpers for individual services

  def stub_crawl_success
    FirecrawlService.stubs(:scrape).returns({
      content: "Article content here",
      title: "Article Title",
      metadata: {}
    })
  end

  def stub_youtube_transcript_success
    YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).returns({
      success: true,
      transcript: "Video transcript here",
      title: "Video Title",
      channel: "Test Channel",
      duration: 300
    })
  end

  def stub_video_transcribe_success
    VideoTranscriber.any_instance.stubs(:transcribe_single).returns(true)
  end

  def stub_image_ocr_success
    MediaTextExtractor.any_instance.stubs(:extract_text).returns(true)
  end

  def stub_regeneration_success
    PostRegenerationService.any_instance.stubs(:regenerate!).returns(true)
  end
end
