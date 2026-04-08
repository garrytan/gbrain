# Sends an approved response email via UserMailer.
class SendResponseJob < ApplicationJob
  include ResendRetryable
  self.priority = Priority::User::Async

  def perform(user_email_id)
    email = UserEmail.find(user_email_id)
    return unless email.status == "approved"

    email.mark_sending!
    message = UserMailer.response(email).deliver_now
    resend_id = message.message_id&.delete("<>")
    email.update!(sent_message_id: resend_id) if resend_id.present?
    email.mark_sent!
  rescue Resend::Error::RateLimitExceededError, Resend::Error::InternalServerError
    raise # Let retry_on handle
  rescue ActiveRecord::RecordNotFound
    Rails.logger.warn "[SendResponseJob] UserEmail #{user_email_id} not found"
  rescue => e
    Rails.logger.error("[SendResponseJob] Failed for email ##{user_email_id}: #{e.class} - #{e.message}")
    email&.update!(status: "failed", failed_stage: "sending", error_message: "#{e.class}: #{e.message}".truncate(500))
  end
end
