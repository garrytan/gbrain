# Monitors Solid Queue worker health and forces restart on zombie detection.
#
# Problem: SQ worker threads can silently die while the heartbeat thread stays alive.
# The supervisor only checks heartbeats, so it never detects zombie workers.
# Jobs pile up in ReadyExecution for hours.
#
# Solution: A background thread that checks whether jobs are waiting but not being
# processed. After 3 consecutive detections (3 minutes), sends TERM to force a
# graceful shutdown. Fly.io auto-restarts the machine.
#
# Also monitors per-priority starvation — the whole point of priority ordering is
# that User::Waiting jobs never queue behind Pipeline work. This watchdog proves
# that's actually happening in production.
#
# Registered via SolidQueue.on_start in config/initializers/solid_queue.rb.
# Only runs in the worker process, never in web.
#
class SolidQueueWatchdog
  POLL_INTERVAL = 60          # Check every 60 seconds
  STRIKES_BEFORE_KILL = 3     # 3 consecutive zombie detections = restart
  IDLE_THRESHOLD = 5.minutes  # Jobs waiting > this with no completions = suspicious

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

  # Gross total-depth alert. With everything on :default, per-queue thresholds
  # are meaningless. This catches "something is very wrong" scenarios.
  TOTAL_DEPTH_WARNING = 1000

  attr_reader :strikes

  def initialize(polled_queues:)
    @polled_queues = polled_queues
    @strikes = 0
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
    zombie_detected = false

    @polled_queues.each do |queue|
      ready_count = ready_count_for(queue)
      next if ready_count == 0

      # If workers are claiming jobs, they're alive — just slow (15-min jobs are normal)
      next if claimed_count_for(queue) > 0

      # Nobody is claiming. Check when we last completed anything on this queue.
      last_completed = last_completed_at(queue)

      if last_completed.nil? || last_completed < IDLE_THRESHOLD.ago
        zombie_detected = true
        ago = last_completed ? "#{((Time.current - last_completed) / 60).round}m ago" : "never"
        log "ZOMBIE: queue=#{queue} ready=#{ready_count} last_completed=#{ago}"
      end
    end

    if zombie_detected
      @strikes += 1
      log "Strike #{@strikes}/#{STRIKES_BEFORE_KILL}"

      if @strikes >= STRIKES_BEFORE_KILL
        trigger_restart!
      end
    else
      if @strikes > 0
        log "Health restored, resetting strikes (was #{@strikes})"
      end
      @strikes = 0
    end

    report_depth_metrics
    check_priority_starvation
    check_critical_claimed_duration
  rescue => e
    # If the DB is down, we can't tell if workers are dead. Don't increment strikes.
    log "Error during health check: #{e.class}: #{e.message}"
    Sentry.capture_exception(e) if defined?(Sentry)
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

    # Gross total-depth alert (replaces per-queue >100 which is meaningless
    # now that everything funnels into :default)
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

  # Detect priority starvation — the metric that proves priority ordering works.
  # Queries the oldest ready job per priority tier and alerts when any tier
  # exceeds its SLO threshold.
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

  # Alert when any critical-queue job has been claimed for too long.
  # The dedicated 5-thread pool is the user-facing SLO — a hung job holds
  # a slot indefinitely. This is the safety net behind Timeout.timeout in
  # ApplicationJob.
  def check_critical_claimed_duration
    # Include transitional old queue names for the deploy window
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

  def trigger_restart!
    msg = "#{STRIKES_BEFORE_KILL} consecutive zombie detections — sending TERM to pid #{Process.pid}"
    log msg
    Sentry.capture_message("SolidQueueWatchdog: #{msg}", level: :warning) if defined?(Sentry)

    # TERM triggers Solid Queue's graceful shutdown. Fly.io auto-restarts the machine.
    Process.kill("TERM", Process.pid)
  end

  def log(msg)
    line = "[#{Time.current.strftime('%H:%M:%S.%L')}] [SolidQueueWatchdog] #{msg}"
    Rails.logger.warn(line)
    $stdout.puts(line) if $stdout.respond_to?(:puts)
    $stdout.flush if $stdout.respond_to?(:flush)
  end
end
