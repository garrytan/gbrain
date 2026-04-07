class NewsScanJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "news-scan"
  CRON_MONITOR_INTERVAL = 1500  # 25 hours (daily scan)

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    scan = NewsScanService.new(verbose: true).run!
    if scan.news_scan_clusters.visible.any?
      log "Sending Story Finder digest to admins (#{scan.news_scan_clusters.visible.count} clusters)"
      AdminMailer.story_finder_digest(scan).deliver_later
    else
      log "Skipping Story Finder digest — no visible clusters"
    end
  end
end
