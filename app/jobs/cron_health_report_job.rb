# Daily cron health report — runs at 8am PT via recurring.yml.
# Always sends — absence of email is itself the alert.
class CronHealthReportJob < ApplicationJob
  include CronRunnable
  self.priority = Priority::Admin::Waiting

  CRON_KEY = "cron-health-report"
  CRON_MONITOR_INTERVAL = 1440  # once per day

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    report = CronHealthReportService.new.generate
    AdminMailer.cron_health_report(report).deliver_now
    Rails.logger.info("[CronHealthReport] Sent: #{report[:total_runs]} runs, #{report[:failures_count]} failures, $#{report[:cost_summary][:total_dollars]} API cost")
  end
end
