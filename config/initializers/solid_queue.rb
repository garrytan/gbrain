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
