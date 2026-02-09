class PostWorthinessEvaluator
  # Engagement thresholds for replies to be considered remarkable
  # (replies below these thresholds are auto-rejected)
  REMARKABLE_LIKES = 1000
  REMARKABLE_RETWEETS = 500
  REMARKABLE_QUOTES = 100

  def initialize(content_bundle)
    @bundle = content_bundle
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
  end

  def evaluate!
    # Fast-reject replies without remarkable engagement
    if reply_tweet? && !remarkable_engagement?
      @bundle.update!(
        post_worthy: false,
        post_worthy_reasoning: "Reply without remarkable engagement (needs #{REMARKABLE_LIKES}+ likes, #{REMARKABLE_RETWEETS}+ RTs, or #{REMARKABLE_QUOTES}+ quotes)",
        worthiness_evaluated_at: Time.current
      )
      return false
    end

    result = evaluate_with_tool_use

    @bundle.update!(
      post_worthy: result[:worthy],
      post_worthy_reasoning: result[:reasoning],
      worthiness_evaluated_at: Time.current
    )

    result[:worthy]
  end

  private

  def evaluate_with_tool_use
    response = @llm.chat(
      messages: [{ role: :user, content: prompt }],
      tools: [worthiness_tool],
      tool_choice: { type: "tool", name: "evaluate_worthiness" }
    )

    # Extract tool use result from LlmClient response
    tool_use = response[:tool_use]&.first
    return { worthy: false, reasoning: "No tool response" } unless tool_use

    input = tool_use[:input]
    input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys
  end

  def worthiness_tool
    {
      name: "evaluate_worthiness",
      description: "Evaluate if content should become a blog post",
      input_schema: {
        type: "object",
        properties: {
          worthy: { type: "boolean", description: "true if post-worthy" },
          reasoning: { type: "string", description: "Brief explanation" }
        },
        required: ["worthy", "reasoning"]
      }
    }
  end

  def prompt
    <<~PROMPT
      Evaluate whether this content should become a blog post on Garry's List.

      ## Content

      #{@bundle.formatted_context_for_ai}

      ## Criteria

      BE PERMISSIVE. When in doubt, include it. Human editors will filter later.

      INCLUDE (worthy: true):
      - Politics at any level (local, state, national, international)
      - Policy discussions (taxes, housing, crime, regulation, trade, etc.)
      - Capitalism, economics, markets
      - History, political history, American history
      - Political philosophy, justice, liberty
      - Biographies or commentary on political/historical figures
      - Media criticism
      - Civic engagement, calls to action
      - Techno-optimism, technological progress, innovation, scientific breakthroughs
      - Abundance mindset, exponential improvement, civilizational progress
      - AI progress, energy abundance, space exploration, nuclear power

      EXCLUDE (worthy: false):
      - Personal/lifestyle content (food, travel, family photos)
      - Mundane startup/VC content (fundraising announcements, job posts, product launches with no broader angle)
      - Simple retweets without meaningful commentary
      - Minor replies or acknowledgments ("thanks!", "congrats!")
      - Pure jokes or memes without substance

      Use the evaluate_worthiness tool to return your assessment.
    PROMPT
  end

  # Check if the root tweet is a reply to someone else
  def reply_tweet?
    root_source = @bundle.root_content_source
    return false unless root_source

    # Check XPost first (has raw API data)
    xpost = XPost.find_by(tweet_id: root_source.source_url&.split("/")&.last)
    if xpost
      return xpost.raw_api_response["in_reply_to_user_id"].present?
    end

    # Fallback: check ContentSource metadata
    root_source.metadata&.dig("in_reply_to_user_id").present?
  end

  # Check if the tweet has remarkable engagement (viral reply)
  def remarkable_engagement?
    root_source = @bundle.root_content_source
    return false unless root_source

    xpost = XPost.find_by(tweet_id: root_source.source_url&.split("/")&.last)
    return false unless xpost

    metrics = xpost.raw_api_response["public_metrics"] || {}
    likes = metrics["like_count"].to_i
    retweets = metrics["retweet_count"].to_i
    quotes = metrics["quote_count"].to_i

    likes >= REMARKABLE_LIKES || retweets >= REMARKABLE_RETWEETS || quotes >= REMARKABLE_QUOTES
  end
end
