class WelcomeMailJob < ApplicationJob
  include ResendRetryable
  self.priority = Priority::User::Async

  def perform(user_email_id)
    user_email = UserEmail.find_by(id: user_email_id)
    return unless user_email
    return unless user_email.status.in?(%w[approved sending])

    user_email.mark_sending! if user_email.status == "approved"
    message = UserMailer.welcome(user_email).deliver_now
    resend_id = message.message_id&.delete("<>")
    user_email.update!(sent_message_id: resend_id) if resend_id.present?
    user_email.mark_sent!
  rescue Resend::Error::RateLimitExceededError, Resend::Error::InternalServerError
    raise # Let retry_on handle
  rescue => e
    Rails.logger.error("[WelcomeMailJob] Failed for email ##{user_email_id}: #{e.class} - #{e.message}")
    user_email&.update!(status: "failed", failed_stage: "sending", error_message: "#{e.class}: #{e.message}".truncate(500))
  end
end
