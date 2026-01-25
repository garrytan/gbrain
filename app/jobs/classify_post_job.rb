class ClassifyPostJob < ApplicationJob
  queue_as :default

  def perform(post_id)
    post = Post.find(post_id)

    # Skip if already classified
    return if post.post_classifications.any?

    # Build text from post fields
    text = [post.title, post.tldr, post.body].compact.join("\n\n")

    # Use class method to find matching channels
    Channel.match_by_keywords(text).each do |channel|
      post.post_classifications.create!(
        channel: channel,
        confidence: 1.0,
        inherited: false
      )
    end
  end
end
