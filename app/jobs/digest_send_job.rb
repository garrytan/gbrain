class DigestSendJob < ApplicationJob
  queue_as :low

  def perform
    # Find the most recent run that's ready to send
    run = DigestRun.where(status: %w[ready_for_review]).order(created_at: :desc).first

    unless run
      Rails.logger.info "[DigestSendJob] No ready_for_review runs found, skipping"
      return
    end

    Rails.logger.info "[DigestSendJob] Found run ##{run.id} (#{run.status}), #{run.digest_emails.count} emails"

    # Auto-approve any generated-but-not-yet-approved emails (bulk approve for hands-off weeks)
    generated_emails = run.digest_emails.where(status: "generated")
    if generated_emails.any?
      Rails.logger.info "[DigestSendJob] Auto-approving #{generated_emails.count} generated emails"
      generated_emails.update_all(status: "approved", approved_at: Time.current)
      run.update!(approved_count: run.digest_emails.where(status: "approved").count)
    end

    # Send
    DigestSendService.new.send_approved!(run)
  end
end
