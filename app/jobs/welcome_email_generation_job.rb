# Generates a welcome email for a user asynchronously.
# Queued after screening completes for applicants with affinity_score >= 0.
class WelcomeEmailGenerationJob < ApplicationJob
  queue_as :low

  def perform(user_id)
    user = User.find(user_id)
    WelcomeEmailGenerator.new(user).generate!
  rescue ActiveRecord::RecordNotFound
    Rails.logger.warn "[WelcomeEmailGenerationJob] User #{user_id} not found"
  end
end
