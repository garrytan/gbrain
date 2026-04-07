# Rescores an applicant after receiving a reply during conversational onboarding.
# Enriches profile_snapshot with conversation data, rescores, appends score_history.
#
# Chain: OutreachRescorer (scoring) → ConversationIntelligenceJob (extraction) → AutoDraftJob
# The intelligence + auto-draft chain MUST run even if rescoring is skipped
# (e.g., no screening exists yet). Downstream jobs have their own guards.
class OutreachRescorerJob < ApplicationJob
  self.priority = Priority::Pipeline

  limits_concurrency to: 1, key: ->(user_id) { "outreach_rescore_#{user_id}" }

  def perform(user_id)
    user = User.find(user_id)

    begin
      OutreachRescorer.new(user).rescore!
    rescue => e
      Rails.logger.error "[OutreachRescorerJob] Rescoring failed for user #{user_id}: #{e.class} - #{e.message}"
      Sentry.capture_exception(e, extra: { user_id: user_id }) if defined?(Sentry)
      # Continue to chain — extraction + auto-draft should still run
    end

    # Always chain to intelligence extraction + auto-draft, even if rescoring
    # failed or was skipped (no screening).
    ConversationIntelligenceJob.perform_later(user_id) if defined?(ConversationIntelligenceJob)
  rescue ActiveRecord::RecordNotFound
    Rails.logger.warn "[OutreachRescorerJob] User #{user_id} not found"
  end
end
