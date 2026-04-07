# Extracts structured profile data from conversation thread.
# Chained from OutreachRescorerJob after rescoring completes.
class ConversationIntelligenceJob < ApplicationJob
  self.priority = Priority::Pipeline

  limits_concurrency to: 1, key: ->(user_id) { "conversation_intel_#{user_id}" }

  def perform(user_id)
    user = User.find(user_id)
    ConversationIntelligenceExtractor.new(user).extract!

    # Auto-generate next draft after extraction completes
    AutoDraftJob.perform_later(user_id)
  rescue ActiveRecord::RecordNotFound
    Rails.logger.warn "[ConversationIntelligenceJob] User #{user_id} not found"
  rescue => e
    Rails.logger.error "[ConversationIntelligenceJob] Failed for user #{user_id}: #{e.class} - #{e.message}"
    raise
  end
end
