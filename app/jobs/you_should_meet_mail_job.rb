class YouShouldMeetMailJob < ApplicationJob
  include ResendRetryable
  queue_as :bulk

  def email_model_class
    EventMeetingEmail
  end

  def perform(email_id)
    email = EventMeetingEmail.find_by(id: email_id)
    return unless email
    return unless email.status.in?(%w[approved sending])

    message = EventMailer.you_should_meet(email).deliver_now
    resend_id = message.message_id&.delete("<>")
    email.mark_sent!(resend_id)
  rescue Resend::Error::RateLimitExceededError, Resend::Error::InternalServerError
    raise # Let ResendRetryable handle
  rescue => e
    Rails.logger.error("[YouShouldMeetMailJob] Failed for ##{email_id}: #{e.class} - #{e.message}")
    email&.mark_failed!(e)
  end
end
