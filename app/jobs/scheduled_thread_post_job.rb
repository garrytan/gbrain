# Dispatches XThreadPostJob for threads that have reached their scheduled posting time.
# Runs every 5 minutes via recurring.yml.
#
class ScheduledThreadPostJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::User::Waiting

  CRON_KEY = "scheduled-thread-post"
  CRON_MONITOR_INTERVAL = 10  # every 5 minutes

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    threads = XThread.ready_to_post
    return if threads.empty?

    Rails.logger.info "[ScheduledThreadPostJob] #{threads.count} thread(s) ready to post"

    threads.find_each do |x_thread|
      XThreadPostJob.perform_later(x_thread.id)
      Rails.logger.info "[ScheduledThreadPostJob] Queued XThreadPostJob for XThread##{x_thread.id}"
    rescue => e
      Rails.logger.error "[ScheduledThreadPostJob] Failed to queue XThread##{x_thread.id}: #{e.message}"
      Sentry.capture_exception(e, extra: { x_thread_id: x_thread.id })
    end
  end
end
