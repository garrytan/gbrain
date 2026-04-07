class GeoipRefreshJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "geoip-refresh-weekly"
  CRON_MONITOR_INTERVAL = 10080 # 7 days in minutes

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    Rails.logger.info "[GeoipRefreshJob] Downloading from MaxMind..."

    service = GeoipRefreshService.new
    service.download_from_maxmind!

    Rails.logger.info "[GeoipRefreshJob] Uploading to S3..."
    cdn_url = service.upload_to_s3!

    Rails.logger.info "[GeoipRefreshJob] Done. CDN: #{cdn_url}"
  end
end
