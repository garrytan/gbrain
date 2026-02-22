# Detects and recovers emails/runs stuck in "sending" status.
#
# Runs every 5 minutes via StuckEmailRecoveryJob (production only).
# This is a defensive safety net — the primary finalization is in
# DigestSendService#send_approved! (Bug A fix). This catches crashes.
#
# Detection flow:
#
#   STUCK EMAIL DETECTION (cron every 5 min)
#   ────────────────────────────────────────
#                 ┌──────────────┴──────────────┐
#                 │                             │
#       ┌─────────▼─────────┐      ┌────────────▼───────────┐
#       │ DigestRun stuck    │      │ UserEmail stuck         │
#       │ in "sending" >30m  │      │ in "sending" >10m       │
#       └─────────┬─────────┘      └────────────┬───────────┘
#                 │                             │
#       ┌─────────▼─────────┐      ┌────────────▼───────────┐
#       │ Mark run "failed"  │      │ Check EmailEvent for    │
#       │ Approved emails    │      │ actual delivery:        │
#       │ stay approved      │      │   delivered → mark_sent!│
#       │ (admin retries)    │      │   nothing → mark_failed!│
#       └───────────────────┘      └─────────────────────────┘
#
class StuckEmailDetector
  DIGEST_RUN_THRESHOLD = 30.minutes
  USER_EMAIL_THRESHOLD = 10.minutes

  # @return [Hash] { runs_recovered: N, emails_recovered: N }
  def detect_and_recover!
    results = { runs_recovered: 0, emails_recovered: 0 }

    results[:runs_recovered] = recover_stuck_digest_runs!
    results[:emails_recovered] = recover_stuck_user_emails!

    if results[:runs_recovered] > 0 || results[:emails_recovered] > 0
      Rails.logger.warn("[StuckEmailDetector] Recovered #{results[:runs_recovered]} runs, #{results[:emails_recovered]} emails")
    end

    results
  end

  private

  # DigestRuns stuck in "sending" for too long → mark failed
  # Approved emails within the run stay approved so admin can retry.
  def recover_stuck_digest_runs!
    stuck_runs = DigestRun.where(status: "sending")
                          .where("updated_at < ?", DIGEST_RUN_THRESHOLD.ago)
    count = 0

    stuck_runs.find_each do |run|
      Rails.logger.warn("[StuckEmailDetector] DigestRun ##{run.id} stuck in sending since #{run.updated_at}")
      run.mark_failed!("Stuck in sending for >#{DIGEST_RUN_THRESHOLD.inspect} (auto-recovered)")
      count += 1
    end

    count
  end

  # Individual UserEmails stuck in "sending" for too long.
  # Check EmailEvent to see if they were actually delivered.
  def recover_stuck_user_emails!
    stuck_emails = UserEmail.where(status: "sending")
                            .where("updated_at < ?", USER_EMAIL_THRESHOLD.ago)
    return 0 if stuck_emails.none?

    count = 0

    # Batch-load delivery events for all stuck emails
    sent_ids = stuck_emails.filter_map(&:sent_message_id)
    delivered_ids = if sent_ids.any?
      EmailEvent.where(resend_email_id: sent_ids, event_type: %w[delivered sent])
                .pluck(:resend_email_id).to_set
    else
      Set.new
    end

    stuck_emails.find_each do |email|
      if email.sent_message_id.present? && delivered_ids.include?(email.sent_message_id)
        # Actually delivered — mark sent
        Rails.logger.info("[StuckEmailDetector] UserEmail ##{email.id} was actually delivered, marking sent")
        email.mark_sent!
      else
        # Not delivered — mark failed
        Rails.logger.warn("[StuckEmailDetector] UserEmail ##{email.id} stuck in sending, marking failed")
        email.mark_failed!("Stuck in sending for >#{USER_EMAIL_THRESHOLD.inspect} (auto-recovered)")
      end
      count += 1
    end

    count
  end
end
