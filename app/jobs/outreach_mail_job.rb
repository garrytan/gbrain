class OutreachMailJob < ApplicationJob
  include ResendRetryable
  self.priority = Priority::User::Waiting

  def perform(user_email_id)
    user_email = UserEmail.find_by(id: user_email_id)
    return unless user_email
    return unless user_email.status.in?(%w[approved sending])

    user_email.mark_sending! if user_email.status == "approved"
    message = UserMailer.outreach(user_email).deliver_now
    resend_id = message.message_id&.delete("<>")
    user_email.update!(sent_message_id: resend_id) if resend_id.present?
    user_email.mark_sent!

    # Track that personal example was shared (for "radicalized me" conceit — max once)
    if user_email.outreach_step&.start_with?("step_")
      membership = user_email.user&.membership
      membership&.update!(shared_personal_example: true) unless membership&.shared_personal_example?
    end
  rescue Resend::Error::RateLimitExceededError, Resend::Error::InternalServerError
    raise # Let retry_on handle
  rescue => e
    Rails.logger.error("[OutreachMailJob] Failed for email ##{user_email_id}: #{e.class} - #{e.message}")
    user_email&.update!(status: "failed", failed_stage: "sending", error_message: "#{e.class}: #{e.message}".truncate(500))
  end
end
