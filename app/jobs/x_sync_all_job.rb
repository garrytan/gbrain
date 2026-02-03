class XSyncAllJob < ApplicationJob
  queue_as :low

  # Stagger interval between account syncs to avoid X API rate limits
  STAGGER_DELAY = 10.seconds

  def perform
    # Sentry Cron check-in: alerts if sync misses or runs too long
    checkin_id = Sentry.capture_check_in("x-sync-hourly", :in_progress, monitor_config: Sentry::Cron::MonitorConfig.from_interval(60, :minute))

    Rails.logger.info "[XSyncAllJob] Starting sync for all active X accounts..."

    active_accounts = XAccount.active

    if active_accounts.empty?
      Rails.logger.info "[XSyncAllJob] No active X accounts to sync"
      Sentry.capture_check_in("x-sync-hourly", :ok, check_in_id: checkin_id)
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
    Sentry.capture_check_in("x-sync-hourly", :ok, check_in_id: checkin_id)
  rescue => e
    Sentry.capture_check_in("x-sync-hourly", :error, check_in_id: checkin_id) if checkin_id
    raise
  end
end
