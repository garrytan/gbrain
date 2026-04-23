# Shared controller concern for detecting and clearing stale background jobs.
#
# Background jobs can get stuck in "generating" forever when:
# - The Solid Queue worker isn't running
# - The worker process crashes (OOM, segfault, kill -9)
# - An inner rescue swallows a Timeout::Error (inherits from RuntimeError)
# - The job hangs on an external API call
#
# Call clear_stale_generation! at the top of any generation_status polling
# endpoint. If the job has been running longer than the timeout threshold,
# it atomically sets the status to "failed" so the admin sees a retry button.
#
# Uses atomic WHERE to prevent TOCTOU race: if the job completes between
# the check and the update, the WHERE clause prevents overwriting.
#
# Usage:
#   class Admin::StoriesController < Admin::BaseController
#     include GenerationStalenessDetector
#
#     def generation_status
#       clear_stale_generation!(@story, timeout: 10.minutes,
#         started_field: :generation_started_at)
#       render json: { status: @story.generation_status }
#     end
#   end
#
module GenerationStalenessDetector
  extend ActiveSupport::Concern

  private

  # Options:
  #   record:         — the AR record to check (required, positional)
  #   status_field:   — symbol for the status column (default: :generation_status)
  #   active_values:  — array of "in-progress" statuses (default: ["generating"])
  #   timeout:        — Duration (default: 15.minutes)
  #   started_field:  — symbol for the timestamp column (default: :generation_started_at)
  #   failed_status:  — what to set on timeout (default: "failed")
  #   error_field:    — optional field to write error message
  #   on_stale:       — optional lambda for extra cleanup (ProcessingRun marking, etc.)
  def clear_stale_generation!(record,
    status_field: :generation_status,
    active_values: %w[generating],
    timeout: 15.minutes,
    started_field: :generation_started_at,
    failed_status: "failed",
    error_field: nil,
    on_stale: nil)
    current_status = record.send(status_field).to_s
    return unless active_values.include?(current_status)

    started_at = record.send(started_field)
    return unless started_at.present? && started_at < timeout.ago

    Rails.logger.warn "[StaleJobSweeper] Clearing stale #{status_field} for " \
                      "#{record.class.name}##{record.id} " \
                      "(started #{started_at.iso8601}, threshold #{timeout.inspect})"

    updates = { status_field => failed_status }
    updates[error_field] = "Timed out after #{timeout.inspect} — please retry." if error_field
    updates[:failed_stage] = "generation" if record.respond_to?(:failed_stage)

    # Atomic WHERE prevents TOCTOU race: if the job completed between our check
    # and this update, the WHERE clause won't match and rows will be 0.
    rows = record.class.where(id: record.id, status_field => active_values)
                       .update_all(updates)

    if rows > 0
      # Run the caller's cleanup callback FIRST so durable state changes
      # (e.g. clearing async_job_type) don't get skipped when a telemetry
      # call below raises.
      on_stale&.call(record)

      if defined?(Sentry)
        begin
          Sentry.add_breadcrumb(Sentry::Breadcrumb.new(
            category: "stale_job_sweeper",
            message: "Cleared stale #{status_field} for #{record.class.name}##{record.id}",
            data: { started_at: started_at.iso8601, timeout: timeout.inspect }
          ))
        rescue
          # Sentry can raise in test env when not configured; swallow so the
          # sweep's side effects still take hold.
        end
      end
    end

    record.reload
  rescue => e
    Rails.logger.error "[StaleJobSweeper] Failed to clear stale #{status_field} for " \
                       "#{record.class.name}##{record.id}: #{e.class}: #{e.message}"
  end
end
