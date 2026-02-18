# Solid Queue configuration
#
# process_alive_threshold: How long Solid Queue waits before considering a worker dead.
# Our ProcessJob has OVERALL_TIMEOUT = 15 minutes, so we add 1 minute buffer = 16 minutes.
# This matches JOB_TIMEOUT_THRESHOLD in lib/tasks/queue.rake.
#
Rails.application.config.solid_queue.process_alive_threshold = 16.minutes

# Watchdog: detects zombie workers (alive heartbeat, dead polling threads).
# Runs a background thread in the supervisor process that checks whether jobs are
# waiting but not being processed. After 3 consecutive detections, forces restart.
# Fly.io auto-restarts the machine.
#
# Enable: production always, dev/test with SQ_WATCHDOG=1
#
SolidQueue.on_start do
  if Rails.env.production? || ENV["SQ_WATCHDOG"]
    polled_queues = %w[high default low bulk]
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
