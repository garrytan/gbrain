class PostWorthinessEvaluator
  HAIKU_MODEL = "claude-3-5-haiku-20241022"

  def initialize(content_bundle)
    @bundle = content_bundle
  end

  def evaluate!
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
    client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
    response = client.messages.create(
      model: HAIKU_MODEL,
      max_tokens: 256,
      tools: [worthiness_tool],
      tool_choice: { type: "tool", name: "evaluate_worthiness" },
      messages: [{ role: "user", content: prompt }]
    )

    # Extract tool use result
    tool_use = response.content.find { |c| c.type.to_s == "tool_use" }
    # Input may be a hash or have an accessor
    input = tool_use.input.is_a?(Hash) ? tool_use.input : tool_use.input.to_h
    input.symbolize_keys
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
      Evaluate whether this content should become a blog post on Garry's List, a civic engagement platform for Bay Area politics.

      ## Content

      #{@bundle.formatted_context_for_ai}

      ## Criteria

      INCLUDE (worthy: true):
      - Political commentary on SF/Bay Area/California issues
      - Takes on local politicians, policies, ballot measures
      - Calls to action (email supervisors, attend meetings, vote)
      - Substantive threads explaining political situations
      - Endorsements or critiques of political figures/orgs

      EXCLUDE (worthy: false):
      - Personal/lifestyle content (food, travel, family)
      - Tech/startup content (YC, investing, company news)
      - Simple retweets without meaningful commentary
      - Minor replies or acknowledgments
      - National politics without local angle
      - Jokes or memes without substance

      Use the evaluate_worthiness tool to return your assessment.
    PROMPT
  end
end
