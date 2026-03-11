class ElectionDiscoveryJob < ApplicationJob
  include CronRunnable

  queue_as :low

  CRON_KEY = "election-discovery"
  CRON_MONITOR_INTERVAL = 4320 # 3 days in minutes

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    result = ElectionDiscoveryService.new(verbose: true).discover!

    new_count = (result.dig(:diff, :new_races)&.size || 0) + (result.dig(:diff, :new_measures)&.size || 0)
    error_count = result[:errors]&.size || 0

    if new_count > 0 || error_count > 0
      Rails.logger.info "[ElectionDiscoveryJob] Sending discovery summary to admins (#{new_count} new items, #{error_count} errors)"
      AdminMailer.election_discovery_summary(result).deliver_later
    else
      Rails.logger.info "[ElectionDiscoveryJob] Skipping discovery email — no new items or errors"
    end
  end
end
