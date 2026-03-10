class NewsScanJob < ApplicationJob
  include CronRunnable

  queue_as :low

  CRON_KEY = "news-scan"
  CRON_MONITOR_INTERVAL = 1500  # 25 hours (daily scan)

  def perform(send_digest: true)
    perform_with_cron_tracking(send_digest: send_digest)
  end

  def perform_cron(send_digest: true)
    scan = NewsScanService.new(verbose: true).run!
    if send_digest && scan.news_scan_clusters.visible.any?
      log "Sending Story Finder digest to admins (#{scan.news_scan_clusters.visible.count} clusters)"
      AdminMailer.story_finder_digest(scan).deliver_later
    else
      log "Skipping Story Finder digest — #{send_digest ? 'no visible clusters' : 'ad-hoc scan'}"
    end
  end
end
