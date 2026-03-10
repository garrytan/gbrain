# Shared ProcessingRun tracking for jobs that do significant work.
#
# Provides a consistent pattern for:
#   - Starting a ProcessingRun when job begins
#   - Completing/failing the run when job ends
#   - Recording individual work item outcomes
#
# Usage:
#   class MyJob < ApplicationJob
#     include ProcessingRunnable
#
#     def perform(record_id)
#       record = MyRecord.find(record_id)
#       start_processing_run!(target: record)
#
#       # Do work...
#       with_outcome(:crawl, record: some_source) do
#         FirecrawlService.scrape(url)
#       end
#
#       complete_processing_run!(final_step: "complete")
#     rescue => e
#       fail_processing_run!(error: e, final_step: "failed")
#       raise
#     end
#   end
#
module ProcessingRunnable
  extend ActiveSupport::Concern

  included do
    attr_accessor :processing_run
  end

  # Start tracking this job run.
  #
  # Handles retries gracefully: if a ProcessingRun already exists for this job_id
  # (from a previous failed attempt), we reset it instead of creating a new one.
  # This is necessary because Active Job preserves job_id across retries.
  #
  # @param target [XPost, Post, ContentBundle, nil] The primary record being processed
  # @param job_type [String, nil] Override the job type (defaults to class name)
  # @param content_bundle [ContentBundle, nil] Explicit content_bundle (for jobs that process both Post and Bundle)
  # @return [ProcessingRun] The created or reset tracking record
  def start_processing_run!(target: nil, job_type: nil, content_bundle: nil, content_source: nil, metadata: nil)
    # Check if we're retrying (ProcessingRun already exists for this job_id)
    existing = ProcessingRun.find_by(job_id: job_id)
    if existing
      # Reset for retry - clear previous failure state
      existing.update!(
        status: "running",
        started_at: Time.current,
        completed_at: nil,
        duration_ms: nil,
        final_step: nil,
        error_class: nil,
        error_message: nil,
        error_backtrace: nil,
        degraded_reason: nil,
        degraded_details: nil,
        work_items_total: 0,
        work_items_success: 0,
        work_items_failed: 0
      )
      # Clear old outcomes from previous attempt
      existing.outcomes.delete_all
      @processing_run = existing
    else
      @processing_run = ProcessingRun.start!(
        job_id: job_id,
        job_type: job_type || self.class.name,
        x_post: target.is_a?(XPost) ? target : nil,
        post: target.is_a?(Post) ? target : nil,
        user: target.is_a?(User) ? target : nil,
        content_bundle: content_bundle || (target.is_a?(ContentBundle) ? target : nil),
        content_source: content_source || (target.is_a?(ContentSource) ? target : nil),
        metadata: metadata
      )
    end
  end

  # Mark the run as successfully completed.
  #
  # @param final_step [String] The final step reached
  def complete_processing_run!(final_step:)
    @processing_run&.complete!(final_step: final_step)

    # Update cached generation_tier column on the post
    if @processing_run&.post
      @processing_run.post.update_column(:generation_tier, @processing_run.post.compute_generation_tier)
    end
  end

  # Mark the run as failed.
  #
  # @param error [Exception] The error that caused the failure
  # @param final_step [String, nil] The step where failure occurred
  def fail_processing_run!(error:, final_step: nil)
    @processing_run&.fail!(error: error, final_step: final_step)
  end

  # Mark the run as timed out (degraded).
  #
  # @param final_step [String, nil] The step where timeout occurred
  def timeout_processing_run!(final_step: nil)
    @processing_run&.timeout!(final_step: final_step)
  end

  # Record a successful work item outcome.
  #
  # @param operation_type [Symbol, String] Type of operation (crawl, youtube_transcript, llm_call, etc.)
  # @param duration_ms [Integer] How long the operation took
  # @param opts [Hash] Additional options (content_source, content_media, service_name)
  def record_success(operation_type:, duration_ms:, **opts)
    return unless @processing_run

    ProcessingOutcome.record_success(
      processing_run: @processing_run,
      operation_type: operation_type,
      duration_ms: duration_ms,
      **opts.slice(:content_source, :content_media, :service_name, :batch_number, :pass_number)
    )
  end

  # Record a failed work item outcome.
  #
  # @param operation_type [Symbol, String] Type of operation
  # @param error [Exception] The error that occurred
  # @param duration_ms [Integer, nil] How long before the failure
  # @param opts [Hash] Additional options
  def record_failure(operation_type:, error:, duration_ms: nil, **opts)
    return unless @processing_run

    ProcessingOutcome.record_failure(
      processing_run: @processing_run,
      operation_type: operation_type,
      error: error,
      duration_ms: duration_ms,
      **opts.slice(:content_source, :content_media, :service_name, :batch_number, :pass_number)
    )
  end

  # Execute a block and automatically record success/failure as an outcome.
  #
  # @param operation_type [Symbol, String] Type of operation
  # @param opts [Hash] Additional options for the outcome record
  # @yield The block to execute
  # @return The result of the block
  def with_outcome(operation_type, **opts)
    return yield unless @processing_run

    start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    begin
      result = yield
      duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)
      record_success(operation_type: operation_type, duration_ms: duration_ms, **opts)
      result
    rescue => e
      duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)
      record_failure(operation_type: operation_type, error: e, duration_ms: duration_ms, **opts)
      raise
    end
  end
end
