require "test_helper"

# Unit tests for ParallelContentProcessor: sync mode and timeout handling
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
