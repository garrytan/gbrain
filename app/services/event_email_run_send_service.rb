class EventEmailRunSendService
  include VerboseLogging

  # Sends all approved emails for an event email run and finalizes the run status.
  #
  # Finalization flow:
  #   send_batch! returns → results[:failed] == 0 → mark_sent!
  #                       → results[:failed] > 0  → mark_failed!
  #   send_batch! raises  → rescue → mark_failed!(error) → re-raise
  #
  def send_approved!(run)
    log "[EventEmailRunSendService].send_approved! - run ##{run.id}"

    run.mark_sending!

    approved_emails = run.user_emails.where(status: "approved")
    log "[EventEmailRunSendService].send_approved! - #{approved_emails.count} approved emails to send"

    results = ResendBatchSender.new.send_batch!(approved_emails,
      mailer_method: ->(email) { EventMailer.ai_event_email(email) },
      on_sent: ->(email) {
        EventEmailRun.increment_counter(:sent_count, email.event_email_run_id)
      }
    )

    if results[:failed] == 0
      run.mark_sent!
      log "[EventEmailRunSendService].send_approved! - run ##{run.id} marked sent"
    else
      run.mark_failed!("#{results[:failed]} emails failed")
      log "[EventEmailRunSendService].send_approved! - run ##{run.id} marked failed (#{results[:failed]} failures)"
    end

    log "[EventEmailRunSendService].send_approved! - results: sent=#{results[:sent]} failed=#{results[:failed]} skipped=#{results[:skipped]}"
    results
  rescue => e
    run.mark_failed!("#{e.class}: #{e.message}") if run.status == "sending"
    raise
  end

  def send_single!(user_email)
    log "[EventEmailRunSendService].send_single! - email ##{user_email.id}"

    EventEmailMailJob.perform_later(user_email.id)
  end
end
