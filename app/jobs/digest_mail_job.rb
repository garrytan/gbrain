class DigestMailJob < ApplicationJob
  queue_as :bulk

  def perform(digest_email_id)
    digest_email = DigestEmail.find_by(id: digest_email_id)
    return unless digest_email
    return unless digest_email.status.in?(%w[approved sending])

    DigestMailer.digest(digest_email).deliver_now

    digest_email.update!(status: "sent", sent_at: Time.current)
    digest_email.user.update_columns(last_digest_sent_at: Time.current)
    DigestRun.increment_counter(:sent_count, digest_email.digest_run_id)
  rescue => e
    Rails.logger.error("[DigestMailJob] Failed for email ##{digest_email_id}: #{e.class} - #{e.message}")
    digest_email&.update!(status: "failed", error_message: "#{e.class}: #{e.message}".truncate(500))
  end
end
