# Builds a structured cron health report for the daily email.
# Queries CronLog for last 24h status, detects overdue tasks,
# and includes API cost summary from ApiUsageLog.
#
# Usage:
#   service = CronHealthReportService.new
#   report = service.generate
#   AdminMailer.cron_health_report(report).deliver_now
#
class CronHealthReportService
  include CronScheduleHelper

  def generate
    logs_24h = CronLog.where(started_at: 24.hours.ago..)
    tasks = load_task_statuses

    failures = tasks.select { |t| t[:recent_failures] > 0 }
    overdue = tasks.select { |t| t[:overdue] }
    outliers = detect_duration_outliers(tasks)

    {
      date: Date.current.to_s,
      total_tasks: tasks.size,
      total_runs: logs_24h.count,
      successes: logs_24h.successful.count,
      failures_count: logs_24h.failed.count,
      failures: failures,
      overdue: overdue,
      outliers: outliers,
      tasks: tasks,
      cost_summary: build_cost_summary
    }
  end

  private

  def detect_duration_outliers(tasks)
    # Batch: load 7-day durations for all tasks with a last_duration_ms
    candidates = tasks.select { |t| t[:last_duration_ms] }
    return [] if candidates.empty?

    cron_keys = candidates.map { |t| t[:cron_key] }
    durations_by_key = CronLog.where(task_key: cron_keys, status: "success")
      .where(started_at: 7.days.ago..)
      .where.not(duration_ms: nil)
      .group(:task_key)
      .pluck(:task_key, Arel.sql("ARRAY_AGG(duration_ms ORDER BY duration_ms)"))
      .to_h

    candidates.select do |task|
      durations = durations_by_key[task[:cron_key]]
      next false unless durations && durations.size >= 3

      median = durations[durations.size / 2]
      task[:last_duration_ms] > median * 2
    end
  end

  def build_cost_summary
    since = 24.hours.ago
    total_cents = ApiUsageLog.total_cost(since: since)

    by_service = ApiUsageLog.where(created_at: since..)
      .group(:service)
      .sum(:estimated_cost_cents)

    call_counts = ApiUsageLog.where(created_at: since..)
      .group(:service)
      .count

    {
      total_dollars: (total_cents.to_f / 100).round(2),
      by_service: by_service.transform_values { |v| (v.to_f / 100).round(2) },
      call_counts: call_counts
    }
  end
end
