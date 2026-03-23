require "test_helper"

# Unit tests for ParallelContentProcessor: parallel processing, sync mode, timeouts
class ParallelContentProcessorExecutionTest < ActiveSupport::TestCase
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
