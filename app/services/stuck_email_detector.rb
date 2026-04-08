# Detects and recovers emails/runs stuck in bad states.
#
# Runs every 5 minutes via StuckEmailRecoveryJob (production only).
# This is a defensive safety net — the primary finalization is in
# DigestSendService#send_approved! (Bug A fix). This catches crashes.
#
# Detection flow:
#
#   STUCK EMAIL DETECTION (cron every 5 min)
#   ────────────────────────────────────────
#          ┌──────────┼──────────────────────────┐
#          │          │                          │
#   UserEmail stuck  UserEmail orphaned     DigestRun stuck
#    in phase?        in "pending"?           in phase?
#   ┌─────┴─────┐    >15 min on active   ┌────────┴────────┐
#   │           │    run <24h old         │                │
# "generating" "sending"  │          "generating"     "sending"
#  >15 min     >10 min    │           >60-180 min       >30 min
#   │           │     re-enqueue       (scaled by        │
# mark_failed  check   job            user count)    mark_failed
# + incr failed delivery              sweep emails
# + check run  events                 first, then:
#   completion                        if complete:
#                                     ready_for_review
#                                     else: mark_failed
#
class StuckEmailDetector
  DIGEST_RUN_THRESHOLD = 30.minutes
  USER_EMAIL_THRESHOLD = 10.minutes
  GENERATING_EMAIL_THRESHOLD = 15.minutes
  GENERATING_RUN_THRESHOLD = 60.minutes
  ORPHANED_PENDING_THRESHOLD = 15.minutes
  ORPHANED_PENDING_RUN_AGE = 24.hours
  STALE_RUN_AGE = 7.days

  # @return [Hash] { runs_recovered: N, emails_recovered: N, runs_archived: N }
  def detect_and_recover!
    results = { runs_recovered: 0, emails_recovered: 0, runs_archived: 0 }

    # Re-enqueue orphaned pending emails first (gives them a chance to run
    # before the generating/sending recovery marks things as failed)
    results[:emails_recovered] += recover_orphaned_pending_emails!

    # Then recover emails stuck mid-execution, then runs
    results[:emails_recovered] += recover_stuck_generating_emails!
    results[:emails_recovered] += recover_stuck_user_emails!
    results[:runs_recovered] += recover_stuck_generating_runs!
    results[:runs_recovered] += recover_stuck_digest_runs!

    # Auto-archive stale unsent runs (>7 days old, never sent)
    results[:runs_archived] += archive_stale_runs!

    if results[:runs_recovered] > 0 || results[:emails_recovered] > 0
      Rails.logger.warn("[StuckEmailDetector] Recovered #{results[:runs_recovered]} runs, #{results[:emails_recovered]} emails")
    end
    if results[:runs_archived] > 0
      Rails.logger.info("[StuckEmailDetector] Auto-archived #{results[:runs_archived]} stale runs")
    end

    results
  end

  private

  # UserEmails orphaned in "pending" — the enqueue loop in DigestGenerationService
  # or EventEmailGenerationService crashed midway, so these emails were created
  # but never got a job submitted. Re-enqueue rather than mark failed.
  #
  # Scoped to: recent runs (<24h old), not archived, still in generating/failed status.
  # If the parent run was marked failed by an earlier recovery pass, transition it
  # back to generating so completion tracking works when the re-enqueued jobs finish.
  def recover_orphaned_pending_emails!
    count = 0

    # Recover both digest and event email orphans
    count += recover_orphaned_for_run_type!(
      DigestRun, :digest_run_id, UserEmailGenerationJob
    )
    count += recover_orphaned_for_run_type!(
      EventEmailRun, :event_email_run_id, EventEmailGenerationJob
    )

    count
  end

  def recover_orphaned_for_run_type!(run_class, fk_column, job_class)
    eligible_runs = run_class.not_deleted
                             .where(status: %w[generating failed])
                             .where("created_at > ?", ORPHANED_PENDING_RUN_AGE.ago)

    orphaned = UserEmail.where(fk_column => eligible_runs.select(:id))
                        .where(status: "pending")
                        .where("updated_at < ?", ORPHANED_PENDING_THRESHOLD.ago)

    count = 0
    per_run_counts = Hash.new(0)

    orphaned.find_each do |email|
      # Skip if a SolidQueue job already exists for this email — it's not orphaned,
      # just waiting in the queue. Without this check, slow runs (e.g. 4K digests
      # with low thread counts) get their pending emails claimed and then swept as
      # "stale generating" before any thread picks them up.
      next if job_exists_for?(job_class, email.id)

      # Atomically claim: pending→generating prevents duplicate enqueues
      # if the detector runs again before jobs start processing.
      rows = UserEmail.where(id: email.id, status: "pending")
                      .update_all(status: "generating", updated_at: Time.current)
      next unless rows > 0

      Rails.logger.info("[StuckEmailDetector] Re-enqueuing orphaned UserEmail ##{email.id} (#{run_class.name}, created #{email.created_at})")
      begin
        job_class.perform_later(email.id)
      rescue => e
        # If enqueue fails, revert the claim so the next pass can retry
        UserEmail.where(id: email.id, status: "generating").update_all(status: "pending", updated_at: Time.current)
        Rails.logger.error("[StuckEmailDetector] Failed to enqueue #{job_class.name} for UserEmail ##{email.id}: #{e.message}")
        next
      end
      per_run_counts[email.send(fk_column)] += 1
      count += 1
    end

    # Transition failed runs back to generating so completion tracking works.
    # Don't touch failed_count — pending emails were never counted as failures.
    per_run_counts.each do |run_id, re_enqueued|
      updates = { status: "generating", generation_started_at: Time.current }
      updates[:error_message] = nil if run_class.column_names.include?("error_message")
      rows = run_class.where(id: run_id, status: "failed").update_all(updates)
      if rows > 0
        Rails.logger.info("[StuckEmailDetector] Transitioning #{run_class.name} ##{run_id} back to generating for #{re_enqueued} re-enqueued emails")
      end
    end

    count
  end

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
                          failed_stage: "generation",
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
        email.mark_failed!("Stuck in sending for >#{USER_EMAIL_THRESHOLD.inspect} (auto-recovered)", failed_stage: "sending")
      end
      count += 1
    end

    count
  end

  def job_exists_for?(job_class, email_id)
    # Use a savepoint so that a failed query (e.g. queue DB not available in test)
    # doesn't abort the outer transaction and break subsequent queries.
    ActiveRecord::Base.transaction(requires_new: true) do
      SolidQueue::Job.where(class_name: job_class.name, finished_at: nil)
                     .where("arguments::jsonb ->> 'arguments' = ?", "[#{email_id}]")
                     .exists?
    end
  rescue ActiveRecord::StatementInvalid
    false # Queue DB not available (e.g. test environment)
  end

  # Auto-archive runs older than 7 days that were never sent.
  # Applies to both DigestRun and EventEmailRun. Keeps the active
  # list clean without losing data (archived runs are still viewable).
  def archive_stale_runs!
    count = 0

    [DigestRun, EventEmailRun].each do |klass|
      stale = klass.not_deleted
                   .where("created_at < ?", STALE_RUN_AGE.ago)
                   .where.not(status: "sent")
                   .where(sent_count: 0)

      archived = stale.update_all(deleted_at: Time.current)
      if archived > 0
        Rails.logger.info("[StuckEmailDetector] Auto-archived #{archived} stale #{klass.name} runs")
        count += archived
      end
    end

    count
  end
end
