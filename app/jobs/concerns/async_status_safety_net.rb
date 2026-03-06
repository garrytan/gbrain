# Generic job-side safety net for non-Post models.
#
# Catches job crashes and marks the record's status as "failed" so the admin
# sees a retry button. Only fires on failure — successful jobs clear their own
# status. Works via around_perform + ensure.
#
# For Post-specific jobs with chaining detection, see AsyncStateSafetyNet.
#
# Usage:
#   class StoryRegenerationJob < ApplicationJob
#     include AsyncStatusSafetyNet
#
#     def safety_net_record = @story
#     def safety_net_status_field = :generation_status
#
#     def perform(story_id)
#       @story = Story.find(story_id)
#       # ... do work, set generation_status on success ...
#     end
#   end
#
# The concern will:
#   1. Let perform run normally
#   2. On failure (error, crash), check if the record's status is still active
#   3. If still active → set to "failed" (atomic WHERE prevents TOCTOU race)
#   4. On success → do nothing (job is responsible for clearing its own status)
#   5. For retryable jobs (safety_net_max_attempts > 0), skip cleanup on non-final attempts
#
module AsyncStatusSafetyNet
  extend ActiveSupport::Concern

  included do
    around_perform :ensure_status_cleared
  end

  private

  # Override: return the AR record instance (e.g., @story, @x_thread, @event)
  def safety_net_record
    raise NotImplementedError, "#{self.class} must define #safety_net_record"
  end

  # Override: return the status field symbol (e.g., :generation_status)
  def safety_net_status_field
    :generation_status
  end

  # Override: return active status values that indicate "still running"
  def safety_net_active_values
    %w[generating]
  end

  # Override: return the fallback status to set when stuck
  def safety_net_fallback_status
    "failed"
  end

  # Override: max retry attempts. When set, safety net skips cleanup on
  # non-final attempts so retry_on can re-enqueue without a false "failed" state.
  # Set to match your retry_on attempts: value (0 = no retries, cleanup always runs).
  def safety_net_max_attempts
    0
  end

  def ensure_status_cleared
    @safety_net_succeeded = true
    yield
  rescue => e
    @safety_net_succeeded = false
    raise
  ensure
    clear_stuck_status!
  end

  def clear_stuck_status!
    return if @safety_net_succeeded

    record = safety_net_record
    return unless record

    # Skip cleanup if ActiveJob will retry this job — the ensure block fires
    # between retry attempts, and we don't want to mark as "failed" prematurely.
    max = safety_net_max_attempts
    if max > 0 && respond_to?(:executions) && executions < max
      Rails.logger.info "[#{self.class.name}] ensure: skipping cleanup (attempt #{executions}/#{max}, will retry)"
      return
    end

    # Atomic update — only set "failed" if status is still active (prevents TOCTOU race)
    updated = record.class.where(
      id: record.id,
      safety_net_status_field => safety_net_active_values
    ).update_all(safety_net_status_field => safety_net_fallback_status)

    if updated > 0
      Rails.logger.warn "[#{self.class.name}] ensure: clearing stuck #{safety_net_status_field} " \
                        "for #{record.class.name}##{record.id}"
    end
  rescue => e
    # Last resort — don't let ensure block errors mask the original exception
    Rails.logger.error "[#{self.class.name}] ensure: failed to clear status for " \
                       "#{record&.class&.name}##{record&.id}: #{e.class}: #{e.message}"
  end
end
