# Safety net that ALWAYS clears post async state when a job exits.
#
# Problem: Ruby's Timeout::Error inherits from RuntimeError, so inner
# rescue blocks (in PerplexityService, AnthropicAdapter, etc.) can
# swallow it. The job runs past its timeout, eventually exits normally,
# and the post stays stuck in "fact_checking" or "generating" forever.
#
# Solution: around_perform with ensure block. Checks if the post still
# has the same async_job_type this job started with — if so, it was
# never properly cleared, so we clear it. Uses update_columns to skip
# validations (update! can fail with "Generation status is not included
# in the list" for some status values).
#
# Handles chaining correctly: if Part A enqueues Part B and changes
# async_job_type, the ensure block sees a different type and skips.
#
# Usage:
#   class MyJob < ApplicationJob
#     include AsyncStateSafetyNet
#
#     # Optional: override fallback status (default: "failed")
#     def async_fallback_status
#       @previous_status || "edited"
#     end
#
#     def perform(post_id, ...)
#       @post = Post.find(post_id)
#       # ... do work ...
#     end
#   end
#
module AsyncStateSafetyNet
  extend ActiveSupport::Concern

  included do
    around_perform :ensure_async_state_cleared
  end

  private

  def ensure_async_state_cleared
    # Capture the async_job_type BEFORE perform runs so we can detect chaining.
    # @post isn't set yet (it's assigned inside perform), so load from DB directly.
    # The controller already set async_job_type before enqueuing the job.
    post_id = arguments.first
    @_original_async_job_type = Post.where(id: post_id).pick(:async_job_type) if post_id.is_a?(Integer)
    yield
  ensure
    clear_stuck_async_state!
  end

  # Override in jobs to provide the fallback generation_status.
  # Default is "failed" which is safe for all jobs.
  def async_fallback_status
    "failed"
  end

  def clear_stuck_async_state!
    return unless @post

    @post.reload

    # Only clear if the async state still belongs to THIS job.
    # If a chained successor changed async_job_type, leave it alone.
    return unless @post.async_job_type.present?
    return unless @post.async_job_type == @_original_async_job_type

    Rails.logger.warn "[#{self.class.name}] ensure: clearing stuck async state for Post##{@post.id} " \
                      "(async_job_type=#{@post.async_job_type}, setting generation_status=#{async_fallback_status})"

    @post.update_columns(
      generation_status: async_fallback_status,
      async_job_type: nil,
      async_job_started_at: nil
    )
  rescue => e
    # Last resort — don't let ensure block errors mask the original exception
    Rails.logger.error "[#{self.class.name}] ensure: failed to clear async state for Post##{@post&.id}: #{e.class}: #{e.message}"
  end
end
