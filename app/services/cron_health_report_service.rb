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

  def load_task_statuses
    config = Rails.application.config_for(:recurring) rescue {}
    return [] if config.blank?

    # Resolve all cron keys up front
    task_entries = config.map do |key, task_config|
      task_config = task_config.symbolize_keys if task_config.respond_to?(:symbolize_keys)
      [key, task_config, cron_key_for(key, task_config)]
    end

    all_cron_keys = task_entries.map(&:last)

    # Batch: last run per task (2 queries instead of 2N)
    last_runs = CronLog.where(task_key: all_cron_keys)
      .select("DISTINCT ON (task_key) *")
      .order(Arel.sql("task_key, started_at DESC"))
      .index_by(&:task_key)

    failure_counts = CronLog.where(task_key: all_cron_keys, status: "error")
      .where(started_at: 24.hours.ago..)
      .group(:task_key).count

    task_entries.map do |key, task_config, cron_key|
      last_run = last_runs[cron_key]
      next_run = parse_next_run(task_config[:schedule])

      prev_expected = parse_previous_run(task_config[:schedule])
      overdue = if prev_expected && last_run&.started_at
        last_run.started_at < prev_expected
      elsif prev_expected
        true  # never ran, but should have
      else
        false
      end

      {
        key: key.to_s,
        cron_key: cron_key,
        class_name: task_config[:class] || "(command)",
        schedule: task_config[:schedule],
        last_run: last_run,
        last_status: last_run&.status,
        last_duration_ms: last_run&.duration_ms,
        last_error: last_run&.error_message,
        recent_failures: failure_counts[cron_key] || 0,
        next_run: next_run,
        overdue: overdue
      }
    end.compact
  end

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

  def cron_key_for(task_key, task_config)
    klass = task_config[:class]
    if klass.present?
      begin
        klass.constantize::CRON_KEY
      rescue NameError, NoMethodError
        task_key.to_s.tr("_", "-")
      end
    else
      task_key.to_s.tr("_", "-")
    end
  end

  def parse_next_run(schedule)
    return nil if schedule.blank?
    cron = Fugit.parse(schedule)
    cron&.next_time&.to_t
  rescue => e
    nil
  end

  def parse_previous_run(schedule)
    return nil if schedule.blank?
    cron = Fugit.parse(schedule)
    cron&.previous_time&.to_t
  rescue => e
    nil
  end
end
