# Solid Queue configuration
#
# process_alive_threshold: How long Solid Queue waits before considering a worker dead.
# Our ProcessJob has OVERALL_TIMEOUT = 15 minutes, so we add 1 minute buffer = 16 minutes.
# This matches JOB_TIMEOUT_THRESHOLD in lib/tasks/queue.rake.
#
Rails.application.config.solid_queue.process_alive_threshold = 16.minutes
