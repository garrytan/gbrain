class ChannelSummaryJob < ApplicationJob
  include AsyncStatusSafetyNet

  self.priority = Priority::Pipeline

  def safety_net_record = @channel
  def safety_net_status_field = :summary_generation_status
  def safety_net_active_values = %w[generating]

  def perform(channel_id)
    @channel = Channel.find_by(id: channel_id)
    return unless @channel

    # Get 5 most recent posts with full content
    recent_posts = @channel.posts
      .published
      .newest_first
      .limit(5)
      .includes(:rich_text_content)

    if recent_posts.empty?
      @channel.update_columns(summary_generation_status: "idle")
      return
    end

    # Build context with full post content
    post_context = recent_posts.map.with_index do |post, i|
      date = (post.display_date || post.published_at)&.strftime("%B %d, %Y")

      # Get body text - prefer structured_content, fall back to ActionText
      body = post.body.presence || post.content&.to_plain_text
      body = body.to_s.truncate(2000) if body.present?

      <<~POST
        ## Post #{i + 1}: #{post.title}
        Date: #{date}
        #{post.subtitle.present? ? "Subtitle: #{post.subtitle}\n" : ""}
        #{body.present? ? "Content:\n#{body}" : ""}
      POST
    end.join("\n---\n\n")

    prompt = <<~PROMPT
      You are writing a brief summary for a topic channel on Garry's List, a California politics website.

      Channel: #{@channel.display_name}
      Type: #{@channel.channel_type}
      #{@channel.description.present? ? "Description: #{@channel.description}" : ""}

      Here are the most recent posts in this channel (newest first):

      #{post_context}

      Write a 2-3 sentence summary that:
      1. Leads with what's happening RIGHT NOW - the most recent and important developments
      2. Gives readers a reason to care about this topic

      Focus on the NEWS - what's new, what changed, what matters today. Don't just describe the topic in general terms.

      Write in a direct, journalistic style. No fluff. Start with the most important thing.
    PROMPT

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    response = adapter.chat(
      messages: [{ role: "user", content: prompt }],
      max_tokens: 250
    )

    summary = response[:content]
    if summary.present?
      @channel.update!(summary: summary)
      @channel.update_columns(summary_generation_status: "idle")
    else
      Rails.logger.warn("[ChannelSummaryJob] Empty LLM response for Channel##{channel_id}, marking idle")
      @channel.update_columns(summary_generation_status: "idle")
    end
  end
end
