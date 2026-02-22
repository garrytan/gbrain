class DigestSendJob < ApplicationJob
  queue_as :low

  # @param run_id [Integer, nil] specific run to send.
  #   With run_id: sends that run (admin-triggered via controller).
  #   Without run_id: cron path — finds latest ready run, auto-approves, then sends.
  def perform(run_id = nil)
    run = if run_id
      DigestRun.find(run_id)
    else
      cron_find_and_approve!
    end

    return unless run

    Rails.logger.info "[DigestSendJob] Sending run ##{run.id} (#{run.status}), #{run.digest_emails.count} emails"
    DigestSendService.new.send_approved!(run)
  end

  private

  # Cron behavior: find the most recent ready run and auto-approve generated emails
  def cron_find_and_approve!
    run = DigestRun.where(status: %w[ready_for_review]).order(created_at: :desc).first

    unless run
      Rails.logger.info "[DigestSendJob] No ready_for_review runs found, skipping"
      return nil
    end

    Rails.logger.info "[DigestSendJob] Found run ##{run.id} (#{run.status}), #{run.digest_emails.count} emails"

    # Auto-approve any generated-but-not-yet-approved emails (bulk approve for hands-off weeks)
    generated_emails = run.digest_emails.where(status: "generated")
    if generated_emails.any?
      Rails.logger.info "[DigestSendJob] Auto-approving #{generated_emails.count} generated emails"
      generated_emails.update_all(status: "approved", approved_at: Time.current)
      run.update!(approved_count: run.digest_emails.where(status: "approved").count)
    end

    run
  end
end
