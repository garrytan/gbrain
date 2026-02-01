class PostWorthinessEvaluator
  def initialize(content_bundle)
    @bundle = content_bundle
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
  end

  def evaluate!
    # All content goes to LLM for evaluation - no fast-reject heuristics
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

      EXCLUDE (worthy: false):
      - Personal/lifestyle content (food, travel, family photos)
      - Pure tech/startup content (YC, investing, company news) with no broader angle
      - Simple retweets without meaningful commentary
      - Minor replies or acknowledgments ("thanks!", "congrats!")
      - Pure jokes or memes without substance

      Use the evaluate_worthiness tool to return your assessment.
    PROMPT
  end
end
