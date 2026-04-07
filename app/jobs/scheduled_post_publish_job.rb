# Publishes Posts that have reached their scheduled publish_at time.
# Runs every 5 minutes via recurring.yml.
#
class ScheduledPostPublishJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::User::Waiting

  # Cron interval in minutes - used in UI hints for scheduling latency
  PUBLISH_LATENCY_MINUTES = 5

  CRON_KEY = "scheduled-post-publish"
  CRON_MONITOR_INTERVAL = 10  # every 5 minutes

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    posts = Post.ready_to_publish
    return if posts.empty?

    Rails.logger.info "[ScheduledPostPublishJob] #{posts.count} post(s) ready to publish"

    posts.find_each do |post|
      post.publish!
      Rails.logger.info "[ScheduledPostPublishJob] Published Post##{post.id}: #{post.title.truncate(60)}"
    rescue => e
      Rails.logger.error "[ScheduledPostPublishJob] Failed to publish Post##{post.id}: #{e.message}"
      Sentry.capture_exception(e, extra: { post_id: post.id })
    end
  end
end
