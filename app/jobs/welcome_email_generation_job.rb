# Generates a welcome email for a user asynchronously.
# Callers should create a UserEmail(status: "generating") placeholder before queuing.
# limits_concurrency ensures only one generation runs per user at a time.
# The job also skips if the email is already past the generating state (race guard).
class WelcomeEmailGenerationJob < ApplicationJob
  self.priority = Priority::User::Async
  self.max_execution_time = 3.minutes # Opts into kernel-enforced TCP_USER_TIMEOUT (issue #943).

  # Only one welcome email generation per user at a time.
  # If a second job is queued for the same user, Solid Queue blocks it
  # until the first completes — preventing double-generation.
  limits_concurrency to: 1, key: ->(user_id, **) { "welcome_email_#{user_id}" }

  def perform(user_id, corrections: nil)
    user = User.find(user_id)

    # Guard: if user already has a completed welcome email, skip
    existing = user.welcome_emails.last
    if existing && !%w[generating pending failed].include?(existing.status)
      Rails.logger.info "[WelcomeEmailGenerationJob] User #{user_id} already has welcome email in '#{existing.status}' state, skipping"
      return
    end

    WelcomeEmailGenerator.new(user, corrections: corrections).generate!
  rescue ActiveRecord::RecordNotFound
    Rails.logger.warn "[WelcomeEmailGenerationJob] User #{user_id} not found"
  rescue => e
    Rails.logger.error "[WelcomeEmailGenerationJob] Failed for user #{user_id}: #{e.class} - #{e.message}"
    email = User.find_by(id: user_id)&.welcome_emails&.where(status: "generating")&.last
    email&.update!(status: "failed", failed_stage: "generation", error_message: "#{e.class}: #{e.message}".truncate(500))
  end
end
