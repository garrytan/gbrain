# frozen_string_literal: true

# Classifies a post's article type using ContextClassifierService.
# Updates the post's outline JSONB with the new article_type, confidence, and notes.
#
# Used by:
# - Reclassify button (admin UI, single post)
# - Batch reclassify rake task (via BulkJob for concurrency limiting)
#
# Broadcasts a Turbo Stream badge update when complete (for live UI updates).
class ClassifyPostJob < ApplicationJob
  self.priority = Priority::Pipeline

  def perform(post_id)
    post = Post.find_by(id: post_id)
    return unless post
    return if post.title.blank? && post.body.blank?

    result = ContextClassifierService.classify(post)
    return unless result && result[:article_type].present?

    # Update outline JSONB with classification result
    outline = post.outline || {}
    outline["article_type"] = result[:article_type]
    outline["classification_confidence"] = result[:confidence]
    outline["classification_notes"] = result[:notes]
    post.update_column(:outline, outline)

    Rails.logger.info "[ClassifyPostJob] post=#{post_id} type=#{result[:article_type]} " \
                      "confidence=#{result[:confidence]} notes=#{result[:notes]}"

    # Broadcast badge update for live Turbo Stream UI
    broadcast_badge_update(post)
  rescue StandardError => e
    Rails.logger.error "[ClassifyPostJob] Error for post #{post_id}: #{e.class} #{e.message}"
  end

  private

  def broadcast_badge_update(post)
    Turbo::StreamsChannel.broadcast_replace_to(
      post,
      target: "article_type_badge_#{post.id}",
      partial: "admin/posts/article_type_badge",
      locals: { post: post }
    )
  rescue StandardError => e
    # Non-fatal: badge update is cosmetic
    Rails.logger.warn "[ClassifyPostJob] Broadcast failed for post #{post.id}: #{e.message}"
  end
end
