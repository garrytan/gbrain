class ChannelSummaryJob < ApplicationJob
  queue_as :low

  def perform(channel_id)
    channel = Channel.find_by(id: channel_id)
    return unless channel

    # Get recent posts for this channel
    recent_posts = channel.posts
      .published
      .newest_first
      .limit(10)
      .pluck(:title, :subtitle)

    return if recent_posts.empty?

    # Build context for summarization
    post_context = recent_posts.map do |title, subtitle|
      subtitle.present? ? "- #{title}: #{subtitle}" : "- #{title}"
    end.join("\n")

    prompt = <<~PROMPT
      You are summarizing a topic channel for a California politics website.

      Channel: #{channel.display_name}
      Type: #{channel.channel_type}
      Description: #{channel.description || 'N/A'}

      Recent posts in this channel:
      #{post_context}

      Write a 2-3 sentence summary that:
      1. Explains what this topic covers
      2. Mentions any recent developments or themes from the posts
      3. Helps readers understand why they might be interested in this topic

      Keep the tone informative but engaging. Write in third person.
    PROMPT

    adapter = AnthropicAdapter.new(model: "claude-3-5-haiku-20241022")
    response = adapter.chat(
      [{ role: "user", content: prompt }],
      temperature: 0.3,
      max_tokens: 200
    )

    summary = response.dig(:content, 0, :text)
    channel.update(summary: summary) if summary.present?
  end
end
