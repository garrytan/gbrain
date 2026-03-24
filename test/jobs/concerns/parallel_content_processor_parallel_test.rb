require "test_helper"

# Unit tests for ParallelContentProcessor: parallel processing and pass limits.
# Tests verify orchestration logic (pass counting, timeouts, work collection)
# without running the full content pipeline.
class ParallelContentProcessorParallelTest < ActiveSupport::TestCase
  include FailureScenarioHelper

  setup do
    setup_test_bundle_with_all_work_types
    @processor = TestProcessor.new(@bundle, @post)
    # Stub process_work_item to avoid running the full pipeline
    @processor.stubs(:process_work_item).returns(true)
  end

  test "run_parallel_io processes all pending work" do
    @processor.run_parallel_io(bundle: @bundle)

    # Verify it actually ran (current_pass > 0)
    assert_operator @processor.current_pass, :>, 0,
      "Should have processed at least one pass"
  end

  test "run_parallel_io respects MAX_PARALLEL_PASSES limit" do
    # Stub to always return pending work (simulating infinite loop)
    @processor.stubs(:collect_all_pending_work).returns(
      [{ type: :crawl, record: @article_source }]
    )

    @processor.run_parallel_io(bundle: @bundle)

    assert_operator @processor.current_pass, :<=, ParallelContentProcessor::MAX_PARALLEL_PASSES + 1,
      "Should stop at or shortly after MAX_PARALLEL_PASSES"
    assert_operator @processor.current_pass, :>=, ParallelContentProcessor::MAX_PARALLEL_PASSES,
      "Should have reached MAX_PARALLEL_PASSES"
  end

  test "run_parallel_io stops when no time remaining" do
    @processor.job_start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC) - 14.minutes.to_i

    @processor.run_parallel_io(bundle: @bundle, overall_timeout: 15.minutes)

    assert_operator @processor.current_pass, :<=, 1
  end

  test "batch wait raises Timeout::Error when futures exceed remaining time" do
    @processor.job_start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC) - 14.minutes.to_i

    hanging_work = [{ type: :crawl, record: @article_source }]

    # Stub Concurrent::Promises.zip to return a promise that times out immediately
    # (returns false from .wait), avoiding the real 30s wait floor
    mock_promise = mock("promise")
    mock_promise.stubs(:wait).returns(false)
    Concurrent::Promises.stubs(:zip).returns(mock_promise)

    assert_raises(Timeout::Error) do
      @processor.process_batches(hanging_work, overall_timeout: 15.minutes)
    end
  end

  private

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

    def pio_log(message, level: :info)
      Rails.logger.send(level, "[TestProcessor] #{message}")
    end
  end
end
