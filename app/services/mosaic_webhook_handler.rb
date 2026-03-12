# frozen_string_literal: true

# Handles incoming Mosaic webhook events.
#
# WEBHOOK EVENTS
# ==============
#
#   RUN_STARTED   → mark mosaic_processing (idempotent)
#   RUN_PROGRESS  → update mosaic_metadata with progress
#   RUN_FINISHED  → store payload, mark completed, enqueue ClipDownloadJob
#
# SAFETY: Idempotent — skips if already completed or if output clips already exist.
#
class MosaicWebhookHandler
  def handle(payload)
    run_id = payload["run_id"]
    flag = payload["flag"]

    video_gen = VideoGen.find_by(mosaic_run_id: run_id)
    unless video_gen
      Rails.logger.info "[MosaicWebhookHandler] Unknown run_id: #{run_id}"
      return
    end

    Rails.logger.info "[MosaicWebhookHandler] #{flag} for VideoGen ##{video_gen.id} (run_id: #{run_id})"

    case flag
    when "RUN_STARTED"
      video_gen.transition_to!("mosaic_processing")
    when "RUN_PROGRESS"
      video_gen.update!(
        mosaic_metadata: (video_gen.mosaic_metadata || {}).merge(
          "progress" => payload["progress"],
          "node_status_counts" => payload["node_status_counts"]
        )
      )
    when "RUN_FINISHED"
      handle_run_finished(video_gen, payload)
    end
  end

  private

  def handle_run_finished(video_gen, payload)
    # Dedup guard: skip if clips already downloaded
    if video_gen.output_sources.any?
      Rails.logger.info "[MosaicWebhookHandler] Skipping RUN_FINISHED — output clips already exist"
      return
    end

    video_gen.update!(
      mosaic_metadata: payload
    )
    video_gen.transition_to!("completed")

    # Enqueue clip download
    ClipDownloadJob.perform_later(video_gen.id)
  end
end
