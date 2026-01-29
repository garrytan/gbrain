class PostReingestJob < ApplicationJob
  queue_as :high
  limits_concurrency to: 1, key: ->(post_id) { "post_reingest_#{post_id}" }

  def perform(post_id)
    post = Post.find(post_id)
    post.reingest!(verbose: true)
  end
end
