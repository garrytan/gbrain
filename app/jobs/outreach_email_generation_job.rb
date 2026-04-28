# Generates an outreach email for conversational onboarding asynchronously.
# Pattern: follows WelcomeEmailGenerationJob exactly.
class OutreachEmailGenerationJob < ApplicationJob
  self.priority = Priority::User::Async
  self.max_execution_time = 3.minutes # Opts into kernel-enforced TCP_USER_TIMEOUT (issue #943).

  limits_concurrency to: 1, key: ->(user_id, **) { "outreach_email_#{user_id}" }

  def perform(user_id, step:, corrections: nil)
    user = User.find(user_id)
    OutreachEmailGenerator.new(user, step: step, corrections: corrections).generate!
  rescue ActiveRecord::RecordNotFound
    Rails.logger.warn "[OutreachEmailGenerationJob] User #{user_id} not found"
  rescue => e
    Rails.logger.error "[OutreachEmailGenerationJob] Failed for user #{user_id} step #{step}: #{e.class} - #{e.message}"
    email = User.find_by(id: user_id)&.user_emails
      &.where(email_type: "outreach", outreach_step: step, status: "generating")&.last
    email&.update!(status: "failed", failed_stage: "generation", error_message: "#{e.class}: #{e.message}".truncate(500))
  end
end
