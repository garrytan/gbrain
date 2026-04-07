# Daily IP block report — runs at 8am PT via recurring.yml.
# Thin orchestration: delegates to IpBlockReportService.
class IpBlockReportJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Waiting

  CRON_KEY = "ip-block-report"
  CRON_MONITOR_INTERVAL = 1500  # daily (25 hours)

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    service = IpBlockReportService.new
    report = service.generate

    # Skip email if nothing to report
    if report[:blocked_summary].empty? && report[:block_candidates].empty? && report[:device_alerts].empty?
      Rails.logger.info("[IpBlockReport] Nothing to report, skipping email")
      return
    end

    AdminMailer.ip_block_report(report).deliver_now
    Rails.logger.info("[IpBlockReport] Sent report: #{report[:total_hits]} hits, #{report[:block_candidates].size} candidates, #{report[:device_alerts].size} device alerts")
  end
end
