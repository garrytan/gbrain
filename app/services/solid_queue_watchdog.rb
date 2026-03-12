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
# Registered via SolidQueue.on_start in config/initializers/solid_queue.rb.
# Only runs in the worker process, never in web.
#
class SolidQueueWatchdog
  POLL_INTERVAL = 60          # Check every 60 seconds
  STRIKES_BEFORE_KILL = 3     # 3 consecutive zombie detections = restart
  IDLE_THRESHOLD = 5.minutes  # Jobs waiting > this with no completions = suspicious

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
  rescue => e
    # If the DB is down, we can't tell if workers are dead. Don't increment strikes.
    log "Error during health check: #{e.class}: #{e.message}"
    Sentry.capture_exception(e) if defined?(Sentry)
  end

  def report_depth_metrics
    depths_by_queue = SolidQueue::ReadyExecution.group(:queue_name).count
    buffer_depth = ApiUsageLog.buffer_depth

    if defined?(Sentry)
      Sentry.set_context("queue_health", {
        depths_by_queue: depths_by_queue,
        api_log_buffer: buffer_depth
      })
    end

    @depth_warning_at ||= {}

    depths_by_queue.each do |queue_name, depth|
      if depth > 100
        log "Queue depth warning: #{queue_name}=#{depth}"
        if defined?(Sentry) && (@depth_warning_at[queue_name].nil? || @depth_warning_at[queue_name] < 1.hour.ago)
          @depth_warning_at[queue_name] = Time.current
          Sentry.capture_message(
            "Queue depth warning: #{queue_name}=#{depth}",
            level: :warning,
            extra: { queue_name: queue_name, depth: depth, all_depths: depths_by_queue }
          )
        end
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
