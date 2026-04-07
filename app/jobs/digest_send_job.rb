class DigestSendJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::User::Async

  CRON_KEY = "weekly-digest-send"
  CRON_MONITOR_INTERVAL = 10200  # weekly (1 week + buffer)

  # @param run_id [Integer, nil] specific run to send.
  #   With run_id: sends that run (admin-triggered via controller).
  #   Without run_id: cron path — finds latest ready run, auto-approves, then sends.
  # @param frequency [String, nil] when set, scopes cron lookup to this frequency
  #   so daily and weekly cron jobs don't collide.
  def perform(run_id = nil, frequency = nil)
    perform_with_cron_tracking(run_id, frequency)
  end

  def perform_cron(run_id = nil, frequency = nil)
    run = if run_id
      DigestRun.find(run_id)
    else
      cron_find_and_approve!(frequency)
    end

    return unless run

    # Guard: bail if already sent/failed (duplicate job)
    unless run.status.in?(%w[ready_for_review sending])
      Rails.logger.info "[DigestSendJob] Run ##{run.id} status is #{run.status}, skipping"
      return
    end

    Rails.logger.info "[DigestSendJob] Sending run ##{run.id} (#{run.status}), #{run.digest_emails.count} emails"
    DigestSendService.new.send_approved!(run)
  end

  private

  # Cron behavior: find the most recent ready run and auto-approve generated emails
  def cron_find_and_approve!(frequency = nil)
    scope = DigestRun.not_deleted.where(status: %w[ready_for_review])
    scope = scope.where(frequency: frequency) if frequency
    run = scope.order(created_at: :desc).first

    unless run
      Rails.logger.info "[DigestSendJob] No ready_for_review runs found#{frequency ? " for #{frequency}" : ""}, skipping"
      return nil
    end

    Rails.logger.info "[DigestSendJob] Found run ##{run.id} (#{run.status}), #{run.digest_emails.count} emails"

    # Auto-approve any generated-but-not-yet-approved emails (bulk approve for hands-off days)
    generated_emails = run.digest_emails.where(status: "generated")
    if generated_emails.any?
      Rails.logger.info "[DigestSendJob] Auto-approving #{generated_emails.count} generated emails"
      generated_emails.update_all(status: "approved", approved_at: Time.current)
      run.update!(approved_count: run.digest_emails.where(status: "approved").count)
    end

    run
  end
end
