class Admin::CronDashboardController < Admin::BaseController
  def show
    @recurring_tasks = load_recurring_tasks
    @recent_logs = CronLog.where(started_at: 24.hours.ago..).order(started_at: :desc).limit(100)

    # Summary stats
    logs_24h = CronLog.where(started_at: 24.hours.ago..)
    @total_tasks = @recurring_tasks.size
    @runs_24h = logs_24h.count
    @successes_24h = logs_24h.successful.count
    @failures_24h = logs_24h.failed.count
    @running_24h = logs_24h.where(status: "running").count

    # Status filter
    @status_filter = params[:status]
    if @status_filter.present? && %w[success error running].include?(@status_filter)
      @recent_logs = @recent_logs.where(status: @status_filter)
    end
  end

  private

  def load_recurring_tasks
    config = Rails.application.config_for(:recurring) rescue {}
    return [] if config.blank?

    # Resolve all cron keys up front
    task_entries = config.map do |key, task_config|
      task_config = task_config.symbolize_keys if task_config.respond_to?(:symbolize_keys)
      [key, task_config, cron_key_for(key, task_config)]
    end

    all_cron_keys = task_entries.map(&:last)

    # Batch: last run per task (2 queries instead of N)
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
        key: key,
        class_name: task_config[:class] || "(command)",
        queue: task_config[:queue] || "default",
        schedule: task_config[:schedule],
        last_run: last_run,
        recent_failures: failure_counts[cron_key] || 0,
        next_run: next_run,
        overdue: overdue
      }
    end.compact
  end

  def cron_key_for(task_key, task_config)
    # CronRunnable tasks define their own CRON_KEY; command tasks use the recurring.yml key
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
    Rails.logger.warn("[CronDashboard] Failed to parse schedule '#{schedule}': #{e.message}")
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
