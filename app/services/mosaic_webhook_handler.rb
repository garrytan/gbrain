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
    return unless run_id.present?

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
      counts = payload["node_status_counts"] || {}
      total = counts.values.sum.to_f
      completed = (counts["completed"] || 0).to_f
      progress_pct = total > 0 ? ((completed / total) * 100).round : nil

      video_gen.update!(
        mosaic_metadata: (video_gen.mosaic_metadata || {}).merge(
          "progress" => progress_pct,
          "node_status_counts" => counts,
          "updated_nodes" => payload["updated_nodes"]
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
