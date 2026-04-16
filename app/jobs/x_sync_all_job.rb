class XSyncAllJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "x-sync-hourly"
  CRON_MONITOR_INTERVAL = 60 # minutes

  # Stagger interval between account syncs to avoid X API rate limits
  STAGGER_DELAY = 10.seconds

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    Rails.logger.info "[XSyncAllJob] Starting sync for all active X accounts..."

    # Only fetch handles still tracked by at least one newsroom (active join row).
    # Removing the last NewsroomXAccount stops the API call.
    active_accounts = XAccount.active
      .where(id: NewsroomXAccount.active.select(:x_account_id))
      .distinct

    if active_accounts.empty?
      Rails.logger.info "[XSyncAllJob] No active X accounts to sync"
      return
    end

    Rails.logger.info "[XSyncAllJob] Found #{active_accounts.count} active X accounts"

    # Stagger jobs to avoid rate limits
    active_accounts.find_each.with_index do |account, index|
      delay = index * STAGGER_DELAY
      XIngestionJob.set(wait: delay).perform_later(account.id)
      Rails.logger.info "[XSyncAllJob] Queued @#{account.username} with #{delay.to_i}s delay"
    end

    Rails.logger.info "[XSyncAllJob] Queued sync jobs for all active accounts (staggered by #{STAGGER_DELAY.to_i}s)"
  end
end
