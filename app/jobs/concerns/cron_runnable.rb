module CronRunnable
  extend ActiveSupport::Concern

  # Include in recurring jobs to get:
  # 1. Persistent CronLog tracking (survives Solid Queue cleanup)
  # 2. Sentry cron check-ins (alerts on missed runs)
  #
  # Usage:
  #   class MyRecurringJob < ApplicationJob
  #     include CronRunnable
  #     self.priority = Priority::Admin::Scheduled
  #
  #     CRON_KEY = "my-recurring-task"
  #     CRON_MONITOR_INTERVAL = 60  # expected interval in minutes
  #
  #     def perform
  #       perform_with_cron_tracking
  #     end
  #
  #     def perform_cron
  #       # actual work here
  #     end
  #   end

  # Override in subclasses to use a dynamic cron key (e.g. based on args).
  # Default: the class constant CRON_KEY.
  def cron_task_key
    self.class::CRON_KEY
  end

  def perform_with_cron_tracking(*args, **kwargs)
    key = cron_task_key
    Rails.logger.info "[CronRunnable] Starting #{key}"
    cron_log = CronLog.create!(task_key: key, started_at: Time.current, status: "running")
    checkin_id = sentry_check_in(:in_progress)

    perform_cron(*args, **kwargs)

    duration = ((Time.current - cron_log.started_at) * 1000).to_i
    cron_log.update!(status: "success", completed_at: Time.current, duration_ms: duration)
    sentry_check_in(:ok, checkin_id)
  rescue => e
    duration = cron_log&.started_at ? ((Time.current - cron_log.started_at) * 1000).to_i : nil
    cron_log&.update!(status: "error", completed_at: Time.current, error_message: "#{e.class}: #{e.message}", duration_ms: duration)
    sentry_check_in(:error, checkin_id)
    raise
  end

  private

  def sentry_check_in(status, checkin_id = nil)
    return nil unless defined?(Sentry) && Sentry.initialized?
    interval = self.class::CRON_MONITOR_INTERVAL rescue nil
    return nil unless interval

    key = cron_task_key
    if status == :in_progress
      Sentry.capture_check_in(
        key,
        :in_progress,
        monitor_config: Sentry::Cron::MonitorConfig.from_interval(interval, :minute)
      )
    else
      Sentry.capture_check_in(key, status, check_in_id: checkin_id)
    end
  rescue => e
    Rails.logger.warn "[CronRunnable] Sentry check-in failed: #{e.message}"
    nil
  end
end
