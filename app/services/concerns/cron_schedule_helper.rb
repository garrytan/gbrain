require "fugit"

# Shared cron schedule helpers used by both CronDashboardController and
# CronHealthReportService. Resolves cron keys, parses schedules, and loads
# task statuses from CronLog in batched queries.
#
# Usage:
#   include CronScheduleHelper
#   tasks = load_task_statuses  # => [{ key:, cron_key:, class_name:, ... }]
#
module CronScheduleHelper
  # Load all recurring tasks with their latest CronLog status.
  # Returns superset of fields needed by both dashboard and health report.
  #
  #   ┌─────────────────────┐     ┌──────────────┐
  #   │ config/recurring.yml│────►│ resolve keys  │
  #   └─────────────────────┘     └──────┬───────┘
  #                                      │
  #                         ┌────────────┴────────────┐
  #                         ▼                         ▼
  #                  CronLog: last run          CronLog: failure counts
  #                  (DISTINCT ON)              (GROUP BY, 24h)
  #                         │                         │
  #                         └────────────┬────────────┘
  #                                      ▼
  #                              merged task hashes
  #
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
        queue: task_config[:queue] || "default",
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

  # Resolve the cron key for a recurring task entry.
  # CronRunnable tasks define CRON_KEY; others fall back to config key.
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
    Rails.logger.warn("[CronScheduleHelper] Failed to parse schedule '#{schedule}': #{e.message}")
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
