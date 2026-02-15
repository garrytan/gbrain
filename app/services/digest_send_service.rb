class DigestSendService
  include VerboseLogging

  def send_approved!(digest_run)
    log "[DigestSendService].send_approved! - run ##{digest_run.id}"

    digest_run.mark_sending!

    approved_emails = digest_run.digest_emails.where(status: "approved")
    log "[DigestSendService].send_approved! - #{approved_emails.count} approved emails to send"

    approved_emails.find_each do |email|
      DigestMailJob.perform_later(email.id)
    end
  end

  def send_single!(digest_email)
    log "[DigestSendService].send_single! - email ##{digest_email.id}"

    DigestMailJob.perform_later(digest_email.id)
  end
end
