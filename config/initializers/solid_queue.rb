# Solid Queue configuration
#
# process_alive_threshold: How long before Solid Queue considers a worker process dead.
# This detects CRASHED processes (missing heartbeats), not slow jobs. Heartbeats run on
# a separate thread and continue during long-running jobs. 20 minutes provides ample
# buffer for detecting genuinely dead workers.
#
# Job timeouts (15 min standard, 30 min Opus thinking) are independent — they use
# Timeout.timeout which raises within the job, not at the process level.
Rails.application.config.solid_queue.process_alive_threshold = 20.minutes

# Allow long-running jobs (Opus max_thinking up to 40 min) to drain gracefully
# during deploys. SQ exits IMMEDIATELY when idle — this only delays shutdown
# when a job is actually in flight. Works with kill_timeout in fly.toml.
Rails.application.config.solid_queue.shutdown_timeout = 45.minutes

# Watchdog: detects zombie workers (alive heartbeat, dead polling threads).
# Runs a background thread in the supervisor process that checks whether jobs are
# waiting but not being processed. After 3 consecutive detections, forces restart.
# Fly.io auto-restarts the machine.
#
# Enable: production always, dev/test with SQ_WATCHDOG=1
#
SolidQueue.on_start do
  # Pool validation: catch the exact misconfiguration that killed production workers.
  # SolidQueue silently crash-loops when queue DB pool < total worker threads.
  # WILDCARD_CONCURRENCY=32 + 5 critical threads = 37 > pool 20 = dead workers.
  begin
    queue_pool = ActiveRecord::Base.configurations
      .configs_for(env_name: Rails.env, name: "queue")
      &.pool || 5

    queue_config = Rails.application.config_for(:queue)
    # With multiple processes, each forked process gets its own pool.
    # Check that pool >= max threads for any single worker (not total across all workers).
    max_threads_per_worker = Array(queue_config[:workers]).map { |w| w[:threads] || 1 }.max || 1

    if queue_pool < max_threads_per_worker
      Rails.logger.error(
        "[SolidQueue] FATAL: Queue DB pool (#{queue_pool}) < max worker threads (#{max_threads_per_worker}). " \
        "Workers will crash-loop. Increase pool in database.yml or reduce threads in queue.yml."
      )
    else
      Rails.logger.info "[SolidQueue] Pool check OK: pool=#{queue_pool} >= max_threads=#{max_threads_per_worker}"
    end
  rescue => e
    Rails.logger.warn "[SolidQueue] Pool validation skipped: #{e.message}"
  end

  if Rails.env.production? || ENV["SQ_WATCHDOG"]
    # Include old queue names during rolling deploy — old web nodes may still
    # enqueue to high/low/bulk/user_time_sensitive_and_site_critical.
    # Drop the transitional names after deploy quiesces.
    polled_queues = %w[realtime default user_time_sensitive_and_site_critical high low bulk]
    $sq_watchdog = SolidQueueWatchdog.new(polled_queues: polled_queues)
    $sq_watchdog.start
    Rails.logger.info "[SolidQueueWatchdog] Started monitoring queues: #{polled_queues.join(', ')}"
  end
end

SolidQueue.on_stop do
  if $sq_watchdog
    $sq_watchdog.stop
    Rails.logger.info "[SolidQueueWatchdog] Stopped"
    $sq_watchdog = nil
  end
end
