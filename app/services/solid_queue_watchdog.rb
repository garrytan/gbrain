# Observes Solid Queue health and reports to Sentry. Pure observer — never
# mutates queue state or restarts the process. If SQ is broken we want to
# see it broken, not mask it.
#
# What it watches:
#   - Zombie queues (ready jobs but nothing claimed and nothing completing)
#   - Per-priority starvation against STARVATION_THRESHOLDS
#   - Long-claimed jobs on critical queues (realtime SLO safety net)
#   - Stale claimed executions (opted-in past max_execution_time, and
#     non-opted-in past warning threshold)
#   - Total ready depth and ApiUsageLog buffer depth
#
# Registered via SolidQueue.on_start in config/initializers/solid_queue.rb.
# Only runs in the worker process, never in web.
#
class SolidQueueWatchdog
  POLL_INTERVAL = 60          # Check every 60 seconds
  IDLE_THRESHOLD = 5.minutes  # Jobs waiting > this with no completions = suspicious

  # Jobs claimed longer than this without declaring max_execution_time fire a
  # passive Sentry warning so operators know to add one.
  STALE_CLAIMED_WARNING_THRESHOLD = 30.minutes

  # Per-priority SLO thresholds. If the oldest ready job in a priority tier
  # exceeds this age, fire a Sentry warning. Pipeline has no SLO.
  STARVATION_THRESHOLDS = {
    Priority::User::Waiting    => 5.seconds,
    Priority::User::Async      => 5.minutes,
    Priority::Admin::Waiting   => 1.minute,
    Priority::Admin::Scheduled => 15.minutes,
    Priority::Admin::Async     => 15.minutes
    # Priority::Pipeline — no SLO, runs when capacity is available
  }.freeze

  # Gross total-depth alert. Catches "something is very wrong" scenarios.
  TOTAL_DEPTH_WARNING = 1000

  def initialize(polled_queues:)
    @polled_queues = polled_queues
    @running = true
    @thread = nil
  end

  def start
    @thread = Thread.new do
      Thread.current.name = "sq-watchdog"
      loop do
        break unless @running
        sleep POLL_INTERVAL
        break unless @running
        check_health
      end
    end
  end

  def stop
    @running = false
    @thread&.join(5)
  end

  private

  def check_health
    check_zombie_queues
    report_depth_metrics
    check_priority_starvation
    check_critical_claimed_duration
    alert_on_stale_claimed_executions
  rescue => e
    log "Error during health check: #{e.class}: #{e.message}"
    Sentry.capture_exception(e) if defined?(Sentry)
  end

  # Per-queue zombie detection: ready jobs, zero claimed, nothing completed
  # in IDLE_THRESHOLD. Alerts only — no restart.
  def check_zombie_queues
    @zombie_warning_at ||= {}

    @polled_queues.each do |queue|
      ready_count = ready_count_for(queue)
      next if ready_count == 0
      next if claimed_count_for(queue) > 0

      last_completed = last_completed_at(queue)
      next unless last_completed.nil? || last_completed < IDLE_THRESHOLD.ago

      ago = last_completed ? "#{((Time.current - last_completed) / 60).round}m ago" : "never"
      log "ZOMBIE: queue=#{queue} ready=#{ready_count} last_completed=#{ago}"

      if defined?(Sentry) && (@zombie_warning_at[queue].nil? || @zombie_warning_at[queue] < 5.minutes.ago)
        @zombie_warning_at[queue] = Time.current
        Sentry.capture_message(
          "Zombie queue: #{queue} ready=#{ready_count} last_completed=#{ago}",
          level: :error,
          extra: { queue: queue, ready_count: ready_count, last_completed: last_completed }
        )
      end
    end
  rescue => e
    log "Error checking zombie queues: #{e.class}: #{e.message}"
  end

  def report_depth_metrics
    depths_by_queue = SolidQueue::ReadyExecution.group(:queue_name).count
    depths_by_priority = SolidQueue::ReadyExecution
      .joins("JOIN solid_queue_jobs ON solid_queue_jobs.id = solid_queue_ready_executions.job_id")
      .group("solid_queue_jobs.priority")
      .count
    buffer_depth = ApiUsageLog.buffer_depth

    if defined?(Sentry)
      Sentry.set_context("queue_health", {
        depths_by_queue: depths_by_queue,
        depths_by_priority: depths_by_priority,
        api_log_buffer: buffer_depth
      })
    end

    @depth_warning_at ||= {}

    total_depth = depths_by_queue.values.sum
    if total_depth > TOTAL_DEPTH_WARNING
      log "Total queue depth warning: #{total_depth}"
      if defined?(Sentry) && (@depth_warning_at[:total].nil? || @depth_warning_at[:total] < 1.hour.ago)
        @depth_warning_at[:total] = Time.current
        Sentry.capture_message(
          "Total queue depth warning: #{total_depth}",
          level: :warning,
          extra: { total_depth: total_depth, depths_by_queue: depths_by_queue, depths_by_priority: depths_by_priority }
        )
      end
    end

    if buffer_depth > 5000
      log "API usage log buffer growing: #{buffer_depth}"
      if defined?(Sentry) && (@depth_warning_at[:api_buffer].nil? || @depth_warning_at[:api_buffer] < 1.hour.ago)
        @depth_warning_at[:api_buffer] = Time.current
        Sentry.capture_message(
          "API usage log buffer growing: #{buffer_depth}",
          level: :warning,
          extra: { depth: buffer_depth }
        )
      end
    end
  rescue => e
    log "Error reporting depth metrics: #{e.class}: #{e.message}"
  end

  def check_priority_starvation
    oldest_by_priority = SolidQueue::ReadyExecution
      .joins("JOIN solid_queue_jobs ON solid_queue_jobs.id = solid_queue_ready_executions.job_id")
      .group("solid_queue_jobs.priority")
      .minimum("solid_queue_ready_executions.created_at")

    return if oldest_by_priority.empty?

    @starvation_warning_at ||= {}

    STARVATION_THRESHOLDS.each do |priority, threshold|
      oldest_at = oldest_by_priority[priority]
      next unless oldest_at

      age = Time.current - oldest_at
      next unless age > threshold

      log "Priority starvation: priority=#{priority} oldest=#{age.round}s threshold=#{threshold}s"

      if defined?(Sentry) && (@starvation_warning_at[priority].nil? || @starvation_warning_at[priority] < 5.minutes.ago)
        @starvation_warning_at[priority] = Time.current
        Sentry.capture_message(
          "Priority starvation: priority #{priority} waiting #{age.round}s (threshold: #{threshold.to_i}s)",
          level: priority <= Priority::User::Async ? :error : :warning,
          extra: {
            priority: priority,
            age_seconds: age.round,
            threshold_seconds: threshold.to_i,
            all_oldest: oldest_by_priority.transform_values { |t| (Time.current - t).round }
          }
        )
      end
    end
  rescue => e
    log "Error checking priority starvation: #{e.class}: #{e.message}"
  end

  def check_critical_claimed_duration
    critical_queues = %w[realtime user_time_sensitive_and_site_critical high]
    threshold = 30.seconds

    stuck_count = SolidQueue::ClaimedExecution
      .joins("JOIN solid_queue_jobs ON solid_queue_jobs.id = solid_queue_claimed_executions.job_id")
      .where("solid_queue_jobs.queue_name IN (?)", critical_queues)
      .where("solid_queue_claimed_executions.created_at < ?", threshold.ago)
      .count

    return if stuck_count == 0

    log "CRITICAL CLAIMED WARNING: #{stuck_count} job(s) on critical queue claimed > #{threshold.to_i}s"

    @critical_claimed_warning_at ||= nil
    if defined?(Sentry) && (@critical_claimed_warning_at.nil? || @critical_claimed_warning_at < 5.minutes.ago)
      @critical_claimed_warning_at = Time.current
      Sentry.capture_message(
        "Critical queue: #{stuck_count} job(s) claimed > #{threshold.to_i}s",
        level: :error,
        extra: { count: stuck_count, threshold_seconds: threshold.to_i }
      )
    end
  rescue => e
    log "Error checking critical claimed duration: #{e.class}: #{e.message}"
  end

  # Pure alert: flag claimed executions past their job's max_execution_time,
  # and non-opted-in jobs past STALE_CLAIMED_WARNING_THRESHOLD. Never releases
  # the claim — SolidQueue owns lifecycle, we only observe.
  def alert_on_stale_claimed_executions
    claimed = SolidQueue::ClaimedExecution
      .joins("JOIN solid_queue_jobs ON solid_queue_jobs.id = solid_queue_claimed_executions.job_id")
      .select("solid_queue_claimed_executions.*, solid_queue_jobs.class_name, solid_queue_claimed_executions.created_at AS claimed_at")
      .to_a

    return if claimed.empty?

    by_class = claimed.group_by(&:class_name)
    past_max = []
    stale_without_max = []

    by_class.each do |class_name, executions|
      job_class = class_name.safe_constantize
      next unless job_class

      max_time = job_class.try(:max_execution_time)

      if max_time
        executions.each do |execution|
          if execution.claimed_at < max_time.ago
            past_max << { class_name: class_name, job_id: execution.job_id }
          end
        end
      else
        executions.each do |execution|
          if execution.claimed_at < STALE_CLAIMED_WARNING_THRESHOLD.ago
            stale_without_max << { class_name: class_name, job_id: execution.job_id }
          end
        end
      end
    end

    if past_max.any?
      classes = past_max.map { |r| r[:class_name] }.tally
      summary = classes.map { |k, v| "#{k}(#{v})" }.join(", ")
      log "PAST MAX_EXECUTION_TIME: #{past_max.size} executions — #{summary}"

      @past_max_alert_at ||= nil
      if defined?(Sentry) && (@past_max_alert_at.nil? || @past_max_alert_at < 5.minutes.ago)
        @past_max_alert_at = Time.current
        Sentry.capture_message(
          "#{past_max.size} claimed executions past max_execution_time: #{summary}",
          level: :warning,
          extra: { executions: past_max, classes: classes }
        )
      end
    end

    if stale_without_max.any?
      classes = stale_without_max.map { |r| r[:class_name] }.uniq.join(", ")
      log "STALE WARNING: #{stale_without_max.size} claimed executions >#{STALE_CLAIMED_WARNING_THRESHOLD.to_i / 60}min without max_execution_time — #{classes}"

      @stale_warning_at ||= nil
      if defined?(Sentry) && (@stale_warning_at.nil? || @stale_warning_at < 5.minutes.ago)
        @stale_warning_at = Time.current
        Sentry.capture_message(
          "#{stale_without_max.size} jobs claimed >#{STALE_CLAIMED_WARNING_THRESHOLD.to_i / 60}min without max_execution_time: #{classes}",
          level: :warning,
          extra: { jobs: stale_without_max }
        )
      end
    end
  rescue => e
    log "Error checking stale claimed executions: #{e.class}: #{e.message}"
    Sentry.capture_exception(e) if defined?(Sentry)
  end

  def ready_count_for(queue)
    SolidQueue::ReadyExecution.where(queue_name: queue).count
  end

  def claimed_count_for(queue)
    SolidQueue::ClaimedExecution
      .joins("INNER JOIN solid_queue_jobs ON solid_queue_jobs.id = solid_queue_claimed_executions.job_id")
      .where("solid_queue_jobs.queue_name = ?", queue)
      .count
  end

  def last_completed_at(queue)
    SolidQueue::Job
      .where(queue_name: queue)
      .where.not(finished_at: nil)
      .maximum(:finished_at)
  end

  def log(msg)
    line = "[#{Time.current.strftime('%H:%M:%S.%L')}] [SolidQueueWatchdog] #{msg}"
    Rails.logger.warn(line)
    $stdout.puts(line) if $stdout.respond_to?(:puts)
    $stdout.flush if $stdout.respond_to?(:flush)
  end
end
