class DigestSendService
  include VerboseLogging

  # Sends all approved emails for a digest run and finalizes the run status.
  #
  # Finalization flow:
  #   send_batch! returns → results[:failed] == 0 → mark_sent!
  #                       → results[:failed] > 0  → mark_failed!("N emails failed")
  #   send_batch! raises  → rescue → mark_failed!(error) → re-raise
  #
  def send_approved!(digest_run)
    log "[DigestSendService].send_approved! - run ##{digest_run.id}"

    # If controller already claimed (status=sending), skip re-claim.
    # If called from cron (status=ready_for_review), claim atomically.
    if digest_run.status != "sending"
      unless digest_run.claim_for_sending!
        log "[DigestSendService] Run ##{digest_run.id} already claimed (status: #{digest_run.reload.status}), skipping"
        return { sent: 0, failed: 0, skipped: 0, errors: [] }
      end
    end

    approved_emails = digest_run.digest_emails.where(status: "approved")
    log "[DigestSendService].send_approved! - #{approved_emails.count} approved emails to send"

    results = ResendBatchSender.new.send_batch!(approved_emails,
      mailer_method: ->(email) { DigestMailer.digest(email) },
      on_sent: ->(email) {
        email.user.update_columns(last_digest_sent_at: Time.current)
        DigestRun.increment_counter(:sent_count, email.digest_run_id)
      }
    )

    # Skip finalization only when another worker claimed all emails (no-op).
    # If all emails were filtered (bounced/blocked), that's a completed run.
    if results[:sent] == 0 && results[:failed] == 0 && results.fetch(:unclaimed, 0) > 0
      log "[DigestSendService] All emails claimed by another worker for run ##{digest_run.id}, skipping finalization"
      return results
    end

    if results[:failed] == 0
      digest_run.mark_sent!
      log "[DigestSendService].send_approved! - run ##{digest_run.id} marked sent"
    else
      digest_run.mark_failed!("#{results[:failed]} emails failed")
      log "[DigestSendService].send_approved! - run ##{digest_run.id} marked failed (#{results[:failed]} failures)"
    end

    log "[DigestSendService].send_approved! - results: sent=#{results[:sent]} failed=#{results[:failed]} skipped=#{results[:skipped]}"
    results
  rescue => e
    # If send_batch! raises (unexpected), mark the run failed so it doesn't stay stuck in "sending"
    digest_run.mark_failed!("#{e.class}: #{e.message}") if digest_run.status == "sending"
    raise
  end

  def send_single!(digest_email)
    log "[DigestSendService].send_single! - email ##{digest_email.id}"

    DigestMailJob.perform_later(digest_email.id)
  end
end
