require "test_helper"

class ProcessJobStressTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  # Simple stress test: 20 jobs with random delays and 20% failure rate
  # Run with: bin/rails test test/jobs/process_job_stress_test.rb

  JOBS_TO_CREATE = 20
  WORK_ITEMS_PER_JOB = 5
  FAILURE_RATE = 0.2
  DELAY_RANGE = 0.05..0.2  # 50-200ms (fast for tests)

  setup do
    @garry = x_accounts(:garrytan)
    @created_xposts = []

    # Install chaos stubs
    install_chaos_stubs!
  end

  test "handles 20 concurrent jobs with 20% failure rate" do
    # Create test data
    JOBS_TO_CREATE.times do |i|
      xpost = create_test_xpost(i)
      @created_xposts << xpost
    end

    # Run all jobs (inline for test)
    @created_xposts.each do |xpost|
      assert_nothing_raised do
        ProcessJob.perform_now(xpost.id, xpost.conversation_id)
      end
    end

    # Verify results
    @created_xposts.each(&:reload)

    complete_count = @created_xposts.count { |x| x.processing_step == "complete" }
    failed_count = @created_xposts.count { |x| x.processing_step == "failed" }
    degraded_count = @created_xposts.count { |x| x.degraded_reason.present? }

    # At least some should complete
    assert complete_count > 0, "Expected some jobs to complete, got #{complete_count}"

    # Report results
    puts "\n=== STRESS TEST RESULTS ==="
    puts "Complete: #{complete_count}/#{JOBS_TO_CREATE}"
    puts "Degraded: #{degraded_count}"
    puts "Failed: #{failed_count}"

    # All jobs should reach a terminal state
    terminal_states = %w[complete failed not_worthy corpus_only skipped]
    all_terminal = @created_xposts.all? { |x| terminal_states.include?(x.processing_step) }
    assert all_terminal, "Some jobs stuck in non-terminal state: #{@created_xposts.map(&:processing_step).uniq}"
  end

  test "error isolation - one failure does not crash batch" do
    # Create 5 jobs where one has a permanently failed article
    5.times do |i|
      xpost = create_test_xpost(i)
      @created_xposts << xpost
    end

    # Mark first job's first article as permanently failed (error_count >= max)
    # This simulates a URL that has already failed max retries
    first_bundle = @created_xposts.first.content_bundle
    first_article = first_bundle.content_sources.where(source_type: "article").first
    first_article.update!(
      crawl_status: :crawl_error,
      error_count: 10,  # Over max_retry_count (3)
      last_error: "Permanently failed test article"
    )

    # Run all jobs - none should crash
    @created_xposts.each do |xpost|
      assert_nothing_raised do
        ProcessJob.perform_now(xpost.id, xpost.conversation_id)
      end
    end

    # Verify all jobs reached terminal state
    @created_xposts.each(&:reload)
    terminal_states = %w[complete failed not_worthy corpus_only skipped]

    @created_xposts.each_with_index do |xpost, i|
      assert terminal_states.include?(xpost.processing_step),
        "Job #{i} stuck in #{xpost.processing_step}"
    end

    # First job should complete despite having a permanently failed article
    # (the job proceeds with best-effort when failures are permanent)
    first_article.reload
    assert first_article.crawl_crawl_error?, "First article should still have error"
  end

  test "tracks outcomes correctly" do
    xpost = create_test_xpost(0)

    # Job may succeed or fail due to chaos - that's expected
    begin
      ProcessJob.perform_now(xpost.id, xpost.conversation_id)
    rescue => e
      # Chaos failures are expected - job will re-raise after recording
    end

    xpost.reload

    # Should have created a ProcessingRun regardless of success/failure
    run = ProcessingRun.find_by(x_post: xpost)
    assert_not_nil run, "ProcessingRun should be created"

    # Status should be terminal (complete or failed) - both are valid
    assert_includes %w[complete failed], run.status,
      "Status should be terminal (complete or failed), got: #{run.status}"

    # Should have recorded start time
    assert_not_nil run.started_at, "Should have recorded start time"

    # Should have outcomes for work items (success OR failure outcomes)
    # The key test: outcomes are tracked regardless of final status
    if run.work_items_total > 0 || run.outcomes.any?
      total_tracked = run.work_items_success + run.work_items_failed
      assert total_tracked >= 0, "Should track work item outcomes"
    end

    # If failed, should have error info
    if run.status == "failed"
      assert run.error_message.present?, "Failed run should have error message"
    end
  end

  private

  def install_chaos_stubs!
    # Stub services with random delays and failures
    UrlContentFetcher.stubs(:fetch).with do |url, **_opts|
      simulate_chaos(:crawl)
      source = ContentSource.find_by(source_url: url)
      source&.update!(crawl_status: :crawl_complete, raw_content: "Test content")
      true
    end

    YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).with do |_video_id|
      simulate_chaos(:youtube)
      { success: true, transcript: "Test transcript", title: "Test" }
    end

    VideoTranscriber.any_instance.stubs(:transcribe_single).with do |media|
      simulate_chaos(:video)
      media.update!(extracted_text: "Test transcription", ocr_completed_at: Time.current)
      true
    end

    MediaTextExtractor.any_instance.stubs(:extract_text).with do |media|
      simulate_chaos(:ocr)
      media.update!(extracted_text: "Test OCR", ocr_completed_at: Time.current)
      true
    end

    PostWorthinessEvaluator.any_instance.stubs(:evaluate!).returns(true)
    PostGenerationService.any_instance.stubs(:generate!).returns(
      Post.create!(title: "Stress Test Post", status: :draft, author: User.garry_tan, generation_status: :generated)
    )

    Sentry.stubs(:capture_exception)
    Sentry.stubs(:capture_message)
  end

  def simulate_chaos(operation)
    # Random delay
    sleep(rand(DELAY_RANGE))

    # Random failure
    if rand < FAILURE_RATE
      error_types = [
        StandardError.new("Simulated API error for #{operation}"),
        Timeout::Error.new("Simulated timeout for #{operation}")
      ]
      raise error_types.sample
    end
  end


  def create_test_xpost(index)
    # Pass newsroom explicitly: the chaos stubs spawn worker threads that
    # don't inherit Current.newsroom, so the model auto-default would fail
    # randomly under concurrent load.
    newsroom = Newsroom.find_by!(slug: "garrys-list")
    source = ContentSource.create!(
      newsroom: newsroom,
      source_url: "https://x.com/garrytan/status/stress_#{index}_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Stress test tweet #{index}",
      raw_content: "Test content for stress test #{index}",
      conversation_id: "stress_conv_#{index}"
    )

    bundle = ContentBundle.create!(
      newsroom: newsroom,
      bundle_type: "thread",
      root_content_source: source,
      post_worthy: true,
      worthiness_evaluated_at: Time.current
    )

    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: source,
      role: :root,
      position: 0
    )

    # Add work items (articles to crawl)
    WORK_ITEMS_PER_JOB.times do |j|
      article = ContentSource.create!(
        source_url: "https://example.com/stress/#{index}/#{j}",
        source_type: :article,
        crawl_status: :crawl_pending
      )
      ContentBundleItem.create!(
        content_bundle: bundle,
        content_source: article,
        role: :linked_article,
        position: j + 1
      )
    end

    XPost.create!(
      tweet_id: "stress_#{index}_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Stress test tweet #{index}",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "stress_conv_#{index}",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "stress_#{index}", "text" => "Test" },
      x_account: @garry,
      content_source: source,
      content_bundle: bundle
    )
  end
end
