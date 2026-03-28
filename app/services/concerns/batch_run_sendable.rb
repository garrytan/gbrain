# Shared claim→send→finalize→rescue orchestration for batch email runs.
#
# Including class must define:
#   approved_emails(run) — returns the email scope to send
#   mailer_method        — returns a lambda: ->(email) { SomeMailer.action(email) }
#   on_sent(email)       — callback after each successfully sent email
#   service_name         — string for logging (e.g. "DigestSendService")
#
# Flow:
#   claim (atomic) → send_batch! → finalize (mark_sent!/mark_failed!) → rescue
module BatchRunSendable
  extend ActiveSupport::Concern
  include VerboseLogging

  def send_approved!(run)
    log "[#{service_name}].send_approved! - run ##{run.id}"

    # If controller already claimed (status=sending), skip re-claim.
    # If called from cron or another path (status=ready_for_review), claim atomically.
    if run.status != "sending"
      unless run.claim_for_sending!
        log "[#{service_name}] Run ##{run.id} already claimed (status: #{run.reload.status}), skipping"
        return { sent: 0, failed: 0, skipped: 0, errors: [] }
      end
    end

    emails = approved_emails(run)
    log "[#{service_name}].send_approved! - #{emails.count} approved emails to send"

    results = ResendBatchSender.new.send_batch!(emails,
      mailer_method: mailer_method,
      on_sent: ->(email) { on_sent(email) }
    )

    # Skip finalization only when another worker claimed all emails (no-op).
    # If all emails were filtered (bounced/blocked), that's a completed run.
    if results[:sent] == 0 && results[:failed] == 0 && results.fetch(:unclaimed, 0) > 0
      log "[#{service_name}] All emails claimed by another worker for run ##{run.id}, skipping finalization"
      return results
    end

    if results[:failed] == 0
      run.mark_sent!
      log "[#{service_name}].send_approved! - run ##{run.id} marked sent"
    else
      run.mark_failed!("#{results[:failed]} emails failed")
      log "[#{service_name}].send_approved! - run ##{run.id} marked failed (#{results[:failed]} failures)"
    end

    log "[#{service_name}].send_approved! - results: sent=#{results[:sent]} failed=#{results[:failed]} skipped=#{results[:skipped]}"
    results
  rescue => e
    # If send_batch! raises (unexpected), mark the run failed so it doesn't stay stuck in "sending"
    run.mark_failed!("#{e.class}: #{e.message}") if run.status == "sending"
    raise
  end
end
