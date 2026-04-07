class ChannelSummariesDispatchJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "channel-summaries-daily"
  CRON_MONITOR_INTERVAL = 1440 # 24 hours

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    count = 0
    Channel.real.active.find_each do |channel|
      if channel.posts.published.exists?
        ChannelSummaryJob.perform_later(channel.id)
        count += 1
      end
    end
    Rails.logger.info "[ChannelSummariesDispatchJob] Queued #{count} channel summary jobs"
  end
end
