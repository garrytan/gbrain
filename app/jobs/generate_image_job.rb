# Async wrapper for ImageGenerationService.
# The ContentMedia record is created by the controller before this job runs,
# so the client can poll media_status for progress.
#
# Content policy errors are distinguished from generic errors via
# metadata["generation_error_type"] so the UI can show "try another concept"
# instead of a generic error message.
#
class GenerateImageJob < HighMemoryJob
  self.priority = Priority::Admin::Waiting

  def perform(media_id, concept)
    media = ContentMedia.find(media_id)
    style = ImageStyles.for_newsroom(media.content_source&.newsroom)
    ImageGenerationService.new(media: media, concept: concept, style: style).generate!
  rescue ActiveRecord::RecordNotFound
    Rails.logger.error("[GenerateImageJob] Media #{media_id} not found (deleted?)")
  rescue ImageGenerationService::ContentPolicyError => e
    Rails.logger.warn("[GenerateImageJob] Content policy: #{e.message}")
    media&.update!(metadata: media.metadata.to_h.merge("generation_error_type" => "content_policy"))
    media&.mark_error!(e.message)
  rescue => e
    Rails.logger.error("[GenerateImageJob] #{media_id}: #{e.class} - #{e.message}")
    Rails.logger.error(e.backtrace.first(3).join("\n"))
    media&.mark_error!(e.message)
  end
end
