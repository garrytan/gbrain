# Publishes Posts that have reached their scheduled publish_at time.
# Runs every 5 minutes via recurring.yml.
#
class ScheduledPostPublishJob < ApplicationJob
  queue_as :low

  def perform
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
