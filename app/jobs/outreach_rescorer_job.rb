# Rescores an applicant after receiving a reply during conversational onboarding.
# Enriches profile_snapshot with conversation data, rescores, appends score_history.
class OutreachRescorerJob < ApplicationJob
  queue_as :low

  limits_concurrency to: 1, key: ->(user_id) { "outreach_rescore_#{user_id}" }

  def perform(user_id)
    user = User.find(user_id)
    OutreachRescorer.new(user).rescore!
  rescue ActiveRecord::RecordNotFound
    Rails.logger.warn "[OutreachRescorerJob] User #{user_id} not found"
  rescue => e
    Rails.logger.error "[OutreachRescorerJob] Failed for user #{user_id}: #{e.class} - #{e.message}"
    raise
  end
end
