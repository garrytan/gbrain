# Async wrapper for ImageCaptionService.
# Stores result in Rails.cache for polling by the frontend.
#
# Cache key format: "ai_caption:<post_id>:<random_hex>"
# Cache value: { status: "ready", caption: "..." } or { status: "error", error: "..." }
# Expires in 10 minutes.
#
class GenerateCaptionJob < ApplicationJob
  self.priority = Priority::Admin::Waiting

  def perform(post_id, media_id, cache_key, section_text: nil)
    post = Post.find(post_id)
    media = ContentMedia.find(media_id)
    caption = ImageCaptionService.new(post, media, section_text: section_text).generate

    Rails.cache.write(cache_key, { status: "ready", caption: caption }, expires_in: 10.minutes)
  rescue ActiveRecord::RecordNotFound => e
    Rails.logger.error("[GenerateCaptionJob] Record not found: #{e.message}")
    Rails.cache.write(cache_key, { status: "error", error: "Record not found" }, expires_in: 10.minutes)
  rescue => e
    Rails.logger.error("[GenerateCaptionJob] #{post_id}/#{media_id}: #{e.class} - #{e.message}")
    Rails.cache.write(cache_key, { status: "error", error: e.message }, expires_in: 10.minutes)
  end
end
