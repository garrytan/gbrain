# frozen_string_literal: true

# Defensive fallback — polls Mosaic status if webhook doesn't fire.
# Enqueued by MosaicSubmitService with 5-minute delay.
# Re-enqueues itself every 30 seconds while run is still active.
class MosaicPollStatusJob < ApplicationJob
  self.priority = Priority::Admin::Async

  MAX_POLL_ATTEMPTS = 120  # 30s * 120 = 1 hour max

  def perform(video_gen_id, attempt: 1)
    video_gen = VideoGen.find(video_gen_id)

    # No-op if already completed or failed (webhook already handled it)
    return if %w[completed failed].include?(video_gen.status)

    # No-op if no run_id
    return unless video_gen.mosaic_run_id.present?

    # Don't poll placeholder run_ids (submission hasn't completed yet)
    return if video_gen.mosaic_run_id.start_with?("pending_")

    api = MosaicApiService.new
    result = api.get_agent_run(run_id: video_gen.mosaic_run_id)

    status = result["status"]

    case status
    when "completed", "partial_complete"
      # Same as RUN_FINISHED handler (idempotent)
      return if video_gen.output_sources.any?  # Dedup guard

      video_gen.update!(mosaic_metadata: result)
      video_gen.transition_to!("completed")
      ClipDownloadJob.perform_later(video_gen.id)
    when "failed"
      video_gen.fail!("Mosaic run failed: #{result["status_message"] || status}")
    when "cancelled"
      video_gen.fail!("Mosaic run was cancelled")
    else
      # Still running — re-enqueue
      if attempt < MAX_POLL_ATTEMPTS
        MosaicPollStatusJob.set(wait: 30.seconds).perform_later(video_gen_id, attempt: attempt + 1)
      else
        video_gen.fail!("Mosaic polling timed out after #{MAX_POLL_ATTEMPTS} attempts")
      end
    end
  rescue MosaicApiService::MosaicApiError => e
    Rails.logger.warn "[MosaicPollStatusJob] API error: #{e.message}"
    # Re-enqueue on transient errors
    if attempt < MAX_POLL_ATTEMPTS
      MosaicPollStatusJob.set(wait: 30.seconds).perform_later(video_gen_id, attempt: attempt + 1)
    end
  end
end
