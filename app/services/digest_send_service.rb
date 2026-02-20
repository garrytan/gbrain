class DigestSendService
  include VerboseLogging

  def send_approved!(digest_run)
    log "[DigestSendService].send_approved! - run ##{digest_run.id}"

    digest_run.mark_sending!

    approved_emails = digest_run.digest_emails.where(status: "approved")
    log "[DigestSendService].send_approved! - #{approved_emails.count} approved emails to send"

    results = ResendBatchSender.new.send_batch!(approved_emails,
      mailer_method: ->(email) { DigestMailer.digest(email) },
      on_sent: ->(email) {
        email.user.update_columns(last_digest_sent_at: Time.current)
        DigestRun.increment_counter(:sent_count, email.digest_run_id)
      }
    )

    log "[DigestSendService].send_approved! - results: sent=#{results[:sent]} failed=#{results[:failed]} skipped=#{results[:skipped]}"
    results
  end

  def send_single!(digest_email)
    log "[DigestSendService].send_single! - email ##{digest_email.id}"

    DigestMailJob.perform_later(digest_email.id)
  end
end
