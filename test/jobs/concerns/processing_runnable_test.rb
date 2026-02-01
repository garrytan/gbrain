require "test_helper"

class ProcessingRunnableTest < ActiveSupport::TestCase
  # Create a test job class that includes the concern
  class TestJob < ApplicationJob
    include ProcessingRunnable

    def job_id
      @job_id ||= SecureRandom.uuid
    end

    def perform_with_tracking(target: nil)
      start_processing_run!(target: target)
      yield if block_given?
      complete_processing_run!(final_step: "complete")
    rescue => e
      fail_processing_run!(error: e, final_step: "failed")
      raise
    end
  end

  test "start_processing_run! creates a ProcessingRun record" do
    job = TestJob.new
    job.start_processing_run!

    assert_not_nil job.processing_run
    assert_equal "running", job.processing_run.status
    assert_equal "ProcessingRunnableTest::TestJob", job.processing_run.job_type
  end

  test "start_processing_run! with no target" do
    job = TestJob.new
    job.start_processing_run!

    # No target - all FKs should be nil
    assert_not_nil job.processing_run
    assert_equal "running", job.processing_run.status
    assert_nil job.processing_run.x_post
    assert_nil job.processing_run.post
    assert_nil job.processing_run.content_bundle
  end

  test "start_processing_run! with Post target" do
    post = posts(:published_post)
    job = TestJob.new
    job.start_processing_run!(target: post)

    assert_equal post, job.processing_run.post
    assert_nil job.processing_run.x_post
    assert_nil job.processing_run.content_bundle
  end

  test "start_processing_run! with ContentBundle target" do
    bundle = content_bundles(:thread_bundle)
    job = TestJob.new
    job.start_processing_run!(target: bundle)

    assert_equal bundle, job.processing_run.content_bundle
    assert_nil job.processing_run.x_post
    assert_nil job.processing_run.post
  end

  test "complete_processing_run! marks run as complete" do
    job = TestJob.new
    job.start_processing_run!
    job.complete_processing_run!(final_step: "done")

    job.processing_run.reload
    assert_equal "complete", job.processing_run.status
    assert_equal "done", job.processing_run.final_step
    assert_not_nil job.processing_run.completed_at
  end

  test "fail_processing_run! marks run as failed with error and backtrace" do
    job = TestJob.new
    job.start_processing_run!

    error = StandardError.new("Test error")
    error.set_backtrace(["line 1", "line 2", "line 3"])
    job.fail_processing_run!(error: error, final_step: "step_1")

    job.processing_run.reload
    assert_equal "failed", job.processing_run.status
    assert_equal "step_1", job.processing_run.final_step
    assert_equal "StandardError", job.processing_run.error_class
    assert_equal "Test error", job.processing_run.error_message
    assert_includes job.processing_run.error_backtrace, "line 1"
    assert_includes job.processing_run.error_backtrace, "line 2"
  end

  test "timeout_processing_run! marks run as timeout" do
    job = TestJob.new
    job.start_processing_run!
    job.timeout_processing_run!(final_step: "parallel_io")

    job.processing_run.reload
    assert_equal "timeout", job.processing_run.status
    assert_equal "parallel_io", job.processing_run.final_step
  end

  test "record_success creates a success outcome" do
    job = TestJob.new
    job.start_processing_run!
    job.record_success(operation_type: :crawl, duration_ms: 1234, service_name: "firecrawl")

    outcome = job.processing_run.outcomes.last
    assert_equal "crawl", outcome.operation_type
    assert_equal "success", outcome.outcome
    assert_equal 1234, outcome.duration_ms
    assert_equal "firecrawl", outcome.service_name
  end

  test "record_failure creates a failure outcome" do
    job = TestJob.new
    job.start_processing_run!

    error = RuntimeError.new("Connection failed")
    job.record_failure(operation_type: :crawl, error: error, duration_ms: 500, service_name: "firecrawl")

    outcome = job.processing_run.outcomes.last
    assert_equal "crawl", outcome.operation_type
    assert_equal "api_error", outcome.outcome  # Classified as api_error
    assert_equal 500, outcome.duration_ms
    assert_equal "RuntimeError", outcome.error_class
    assert_equal "Connection failed", outcome.error_message
  end

  test "with_outcome records success when block succeeds" do
    job = TestJob.new
    job.start_processing_run!

    result = job.with_outcome(:llm_call, service_name: "anthropic") do
      sleep(0.01)
      "success_result"
    end

    assert_equal "success_result", result
    outcome = job.processing_run.outcomes.last
    assert_equal "llm_call", outcome.operation_type
    assert_equal "success", outcome.outcome
    assert outcome.duration_ms > 0
  end

  test "with_outcome records failure when block raises" do
    job = TestJob.new
    job.start_processing_run!

    assert_raises(RuntimeError) do
      job.with_outcome(:llm_call, service_name: "anthropic") do
        raise RuntimeError, "LLM call failed"
      end
    end

    outcome = job.processing_run.outcomes.last
    assert_equal "llm_call", outcome.operation_type
    assert_equal "api_error", outcome.outcome
    assert_equal "LLM call failed", outcome.error_message
  end

  test "methods are safe when processing_run is nil" do
    job = TestJob.new
    # Don't call start_processing_run!

    # These should not raise
    assert_nothing_raised do
      job.complete_processing_run!(final_step: "done")
      job.fail_processing_run!(error: StandardError.new("test"), final_step: "failed")
      job.timeout_processing_run!(final_step: "timeout")
      job.record_success(operation_type: :crawl, duration_ms: 100)
      job.record_failure(operation_type: :crawl, error: StandardError.new("test"))
    end
  end

  test "with_outcome still executes block when processing_run is nil" do
    job = TestJob.new
    # Don't call start_processing_run!

    result = job.with_outcome(:crawl) do
      "block_result"
    end

    assert_equal "block_result", result
  end
end
