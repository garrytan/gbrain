# Auto-classifies manual posts (without content_bundle) into channels using Haiku LLM.
# Generated posts get channels during generation; this handles admin-created manual posts.
class AutoClassifyPostJob < ApplicationJob
  self.priority = Priority::Pipeline

  def perform(post_id)
    post = Post.find_by(id: post_id)
    return unless post
    return if post.post_classifications.any?

    channels = Channel.real.active.pluck(:name)
    return if channels.empty?

    body_text = post.body.is_a?(String) ? post.body : post.body&.to_plain_text
    content = [post.title, body_text].compact.join("\n\n").truncate(500)
    return if content.blank?

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)
    response = adapter.chat(
      system: "You are a content classifier. Given a blog post title and excerpt, classify it into 1-3 of the provided channel categories. Return ONLY a JSON array of channel name strings, nothing else.",
      messages: [
        { role: "user", content: "Channels: #{channels.join(', ')}\n\nPost:\n#{content}" }
      ]
    )

    text = response.dig(:text) || response.dig(:content, 0, :text) || ""
    parsed = JSON.parse(text)
    return unless parsed.is_a?(Array)

    parsed.first(3).each do |name|
      channel = Channel.find_by(name: name)
      next unless channel
      post.post_classifications.find_or_create_by!(channel: channel) do |pc|
        pc.confidence = 0.8
        pc.inherited = true
      end
    end
  rescue JSON::ParserError => e
    Rails.logger.warn "[AutoClassifyPostJob] Failed to parse LLM response: #{e.message}"
  rescue StandardError => e
    Rails.logger.error "[AutoClassifyPostJob] Error classifying post #{post_id}: #{e.message}"
  end
end
