# Async wrapper for ImageConceptService.
# Stores results in Rails.cache for polling by the Stimulus controller.
#
# Cache key format: "ai_concepts:<post_id>:<random_hex>"
# Cache value: { status: "ready", concepts: [...] } or { status: "error", error: "..." }
# Expires in 10 minutes.
#
class GenerateConceptsJob < ApplicationJob
  self.priority = Priority::Admin::Waiting

  def perform(post_id, cache_key, section_text: nil)
    post = Post.find(post_id)
    style = ImageStyles.for_post(post)
    concepts = ImageConceptService.new(post, section_text: section_text, style: style).generate

    Rails.cache.write(cache_key, { status: "ready", concepts: concepts }, expires_in: 10.minutes)
  rescue ActiveRecord::RecordNotFound => e
    Rails.logger.error("[GenerateConceptsJob] Post #{post_id} not found: #{e.message}")
    Rails.cache.write(cache_key, { status: "error", error: "Post not found" }, expires_in: 10.minutes)
  rescue => e
    Rails.logger.error("[GenerateConceptsJob] #{post_id}: #{e.class} - #{e.message}")
    Rails.cache.write(cache_key, { status: "error", error: e.message }, expires_in: 10.minutes)
  end
end
