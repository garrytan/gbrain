class DigestSendService
  include BatchRunSendable

  def send_single!(digest_email)
    log "[DigestSendService].send_single! - email ##{digest_email.id}"

    DigestMailJob.perform_later(digest_email.id)
  end

  private

  def service_name = "DigestSendService"
  def approved_emails(run) = run.digest_emails.where(status: "approved")
  def mailer_method = ->(email) { DigestMailer.digest(email) }

  def on_sent(email)
    email.user.update_columns(last_digest_sent_at: Time.current)
    DigestRun.increment_counter(:sent_count, email.digest_run_id)
  end
end
