class SyncPostToRagJob < ApplicationJob
  queue_as :default

  # Prevent duplicate syncs for the same post
  limits_concurrency to: 1, key: ->(post_id) { "sync_post_rag_#{post_id}" }

  def perform(post_id)
    post = Post.find_by(id: post_id)
    return unless post&.published?

    BlogPostRagService.sync_post(post)
  end
end
