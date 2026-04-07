# Re-runs analysis on existing media (triggered from show page).
#
class MediaAnalysisJob < ApplicationJob
  include ProcessingRunnable

  self.priority = Priority::Admin::Async

  def perform(content_media_id)
    @media = ContentMedia.unscoped.find(content_media_id)

    start_processing_run!(target: @media.content_source, content_source: @media.content_source)

    with_outcome(:analysis, content_media: @media) do
      MediaAnalysisService.analyze!(@media)
    end

    complete_processing_run!(final_step: "analysis_complete")
  rescue => e
    fail_processing_run!(error: e, final_step: "analysis_failed")
    raise
  end
end
