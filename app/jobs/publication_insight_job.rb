# Generates AI observations for a publication via PublicationInsightService.
#
# Bulk queuing (from rake task or admin button):
#   BulkJob.perform_later("PublicationInsightJob", publication_id)
#
# Direct queuing:
#   PublicationInsightJob.perform_later(publication_id)
class PublicationInsightJob < ApplicationJob
  self.priority = Priority::Admin::Async

  def perform(publication_id)
    publication = Publication.find(publication_id)
    PublicationInsightService.new(publication).generate!
  rescue => e
    Rails.logger.error("[PublicationInsightJob] Failed for Publication##{publication_id}: #{e.class} - #{e.message}")
    insight = PublicationInsight.find_by(publication_id: publication_id)
    insight&.update!(status: "failed", last_error: e.message.truncate(5000))
  end
end
