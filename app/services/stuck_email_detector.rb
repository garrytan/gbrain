# Detects and recovers emails/runs stuck in "generating" or "sending" status.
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
#          UserEmail stuck                DigestRun stuck
#           in phase?                      in phase?
#       ┌─────┴─────┐              ┌────────┴────────┐
#       │           │              │                │
#   "generating"  "sending"    "generating"     "sending"
#    >15 min      >10 min      >60-180 min       >30 min
#       │           │           (scaled by        │
#   mark_failed  check delivery  user count)    mark_failed
#   + incr failed events         sweep emails
#   + check run                  first, then:
#     completion                 if complete:
#                                ready_for_review
#                                else: mark_failed
#
class StuckEmailDetector
  DIGEST_RUN_THRESHOLD = 30.minutes
  USER_EMAIL_THRESHOLD = 10.minutes
  GENERATING_EMAIL_THRESHOLD = 15.minutes
  GENERATING_RUN_THRESHOLD = 60.minutes

  # @return [Hash] { runs_recovered: N, emails_recovered: N }
  def detect_and_recover!
    results = { runs_recovered: 0, emails_recovered: 0 }

    # Recover emails first (fixes counters), then runs (checks transitions)
    results[:emails_recovered] += recover_stuck_generating_emails!
    results[:emails_recovered] += recover_stuck_user_emails!
    results[:runs_recovered] += recover_stuck_generating_runs!
    results[:runs_recovered] += recover_stuck_digest_runs!

    if results[:runs_recovered] > 0 || results[:emails_recovered] > 0
      Rails.logger.warn("[StuckEmailDetector] Recovered #{results[:runs_recovered]} runs, #{results[:emails_recovered]} emails")
    end

    results
  end

  private

  # UserEmails stuck in "generating" for too long — job died mid-execution.
  # Mark failed, increment failed_count, and check if parent run is now complete.
  def recover_stuck_generating_emails!
    stuck_emails = UserEmail.where(status: "generating")
                            .where("updated_at < ?", GENERATING_EMAIL_THRESHOLD.ago)
    return 0 if stuck_emails.none?

    count = 0
    affected_run_ids = Set.new

    stuck_emails.find_each do |email|
      DigestRun.transaction do
        rows = UserEmail.where(id: email.id, status: "generating")
                        .update_all(
                          status: "failed",
                          updated_at: Time.current,
                          error_message: "Stuck in generating for >#{GENERATING_EMAIL_THRESHOLD.inspect} (auto-recovered)"
                        )
        next unless rows > 0

        Rails.logger.warn("[StuckEmailDetector] UserEmail ##{email.id} stuck in generating since #{email.updated_at}, marking failed")
        DigestRun.where(id: email.digest_run_id).update_all("failed_count = failed_count + 1")
        affected_run_ids << email.digest_run_id
        count += 1
      end
    end

    # Check if any affected runs are now complete
    DigestRun.where(id: affected_run_ids, status: "generating").find_each do |run|
      run.reload
      if run.generation_complete?
        Rails.logger.info("[StuckEmailDetector] DigestRun ##{run.id} now complete after email recovery, transitioning to ready_for_review")
        run.mark_ready_for_review!
      end
    end

    count
  end

  # DigestRuns stuck in "generating" for too long — fallback for missed transitions.
  # Timeout scales with user count: 60 min base + 1 min per 50 users, capped at 180 min.
  # Sweeps stuck emails for the run first, then re-checks completion.
  def recover_stuck_generating_runs!
    stuck_runs = DigestRun.where(status: "generating")
    count = 0

    stuck_runs.find_each do |run|
      threshold = run_timeout_for(run)
      next unless run.updated_at < threshold.ago

      Rails.logger.warn("[StuckEmailDetector] DigestRun ##{run.id} stuck in generating since #{run.updated_at} (threshold: #{threshold.inspect})")

      # Sweep stuck emails for THIS run first so counters are accurate
      run.sweep_stale_generating_emails!
      run.reload

      if run.status != "generating"
        # sweep_stale_generating_emails! already transitioned it
        count += 1
        next
      end

      if run.generation_complete?
        Rails.logger.info("[StuckEmailDetector] DigestRun ##{run.id} counters complete, transitioning to ready_for_review")
        run.mark_ready_for_review!
      else
        stuck_count = run.failed_count
        run.mark_failed!("Stuck in generating for >#{threshold.inspect} — #{stuck_count} of #{run.total_count} emails failed (auto-recovered)")
      end
      count += 1
    end

    count
  end

  def run_timeout_for(run)
    base = GENERATING_RUN_THRESHOLD  # 60 minutes
    per_user = (run.total_count / 50.0).ceil.minutes
    [base + per_user, 180.minutes].min
  end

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
