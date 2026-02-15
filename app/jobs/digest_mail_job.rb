class DigestMailJob < ApplicationJob
  queue_as :bulk

  def perform(user_email_id)
    user_email = UserEmail.find_by(id: user_email_id)
    return unless user_email
    return unless user_email.status.in?(%w[approved sending])

    DigestMailer.digest(user_email).deliver_now

    user_email.update!(status: "sent", sent_at: Time.current)
    user_email.user.update_columns(last_digest_sent_at: Time.current)
    DigestRun.increment_counter(:sent_count, user_email.digest_run_id)
  rescue => e
    Rails.logger.error("[DigestMailJob] Failed for email ##{user_email_id}: #{e.class} - #{e.message}")
    user_email&.update!(status: "failed", error_message: "#{e.class}: #{e.message}".truncate(500))
  end
end
