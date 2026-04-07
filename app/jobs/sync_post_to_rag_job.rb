class SyncPostToRagJob < ApplicationJob
  self.priority = Priority::Pipeline

  # Prevent duplicate syncs for the same post
  limits_concurrency to: 1, key: ->(post_id, **) { "sync_post_rag_#{post_id}" }

  def proctitle_description
    post_id = arguments.first
    "SyncPostToRagJob(Post##{post_id})"
  end

  def perform(post_id)
    post = Post.find_by(id: post_id)
    return unless post&.published?

    BlogPostRagService.sync_post(post)
  end
end
