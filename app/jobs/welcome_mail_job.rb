class WelcomeMailJob < ApplicationJob
  queue_as :low

  def perform(user_email_id)
    user_email = UserEmail.find_by(id: user_email_id)
    return unless user_email
    return unless user_email.status.in?(%w[approved sending])

    user_email.mark_sending! if user_email.status == "approved"
    UserMailer.welcome(user_email).deliver_now
    user_email.mark_sent!
  rescue => e
    Rails.logger.error("[WelcomeMailJob] Failed for email ##{user_email_id}: #{e.class} - #{e.message}")
    user_email&.update!(status: "failed", error_message: "#{e.class}: #{e.message}".truncate(500))
  end
end
