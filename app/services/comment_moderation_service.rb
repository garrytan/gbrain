# Scores a comment for moderation using Haiku LLM.
#
# Returns { score: 0-100, reasoning: "..." }
#   100 = perfectly safe, constructive
#   0   = clearly violating (spam, harassment, etc.)
#
# On LLM error: defaults to { score: 50, reasoning: "Scoring failed (...)" }
# so we don't auto-hold on transient failures.
#
# Cost: ~$0.001 per comment (Haiku).
#
class CommentModerationService
  include VerboseLogging

  DEFAULT_SCORE = 50
  ERROR_REASONING = "Scoring failed".freeze

  def initialize(comment)
    @comment = comment
  end

  # Returns { score:, reasoning: }
  def score
    log "[CommentModerationService].score - comment ##{@comment.id}"

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    response = llm.chat(
      system: SYSTEM_PROMPT,
      messages: [{ role: :user, content: build_prompt }],
      tools: [MODERATE_TOOL],
      tool_choice: { type: "tool", name: "moderate_comment" },
      max_tokens: 500
    )

    input = extract_tool_input(response)
    score = input[:score].to_i.clamp(0, 100)
    reasoning = input[:reasoning].to_s

    log "[CommentModerationService].score - result: #{score}/100 — #{reasoning.truncate(80)}"

    { score: score, reasoning: reasoning }
  rescue => e
    log "[CommentModerationService].score - error: #{e.class}: #{e.message}"
    Rails.logger.error("[CommentModerationService] Failed for comment ##{@comment.id}: #{e.class} - #{e.message}")
    { score: DEFAULT_SCORE, reasoning: "#{ERROR_REASONING} (#{e.class})" }
  end

  private

  SYSTEM_PROMPT = <<~PROMPT.freeze
    You are a comment moderator for Garry's List, a civic engagement platform for
    the Bay Area and California. Score the comment on a scale of 0-100 where:

    90-100: Excellent — constructive, substantive, adds to the discussion
    70-89:  Good — on-topic, respectful, reasonable contribution
    40-69:  Marginal — low-effort, somewhat off-topic, or mildly provocative
    20-39:  Poor — rude, trolling, irrelevant, or very low quality
    0-19:   Violating — spam, harassment, threats, hate speech, or abuse

    Consider:
    - Is the comment relevant to the post topic?
    - Is it respectful toward other members?
    - Does it contribute something to the discussion?
    - Is it spam, self-promotion, or nonsensical?

    Be fair. Political disagreement is fine — this is a civic platform. Score based
    on quality and conduct, not political viewpoint. A well-argued opposing view
    scores high. A rude agreement scores low.
  PROMPT

  MODERATE_TOOL = {
    name: "moderate_comment",
    description: "Score a comment for moderation",
    input_schema: {
      type: "object",
      properties: {
        score: {
          type: "integer",
          description: "Moderation score 0-100 (100 = safe, 0 = violating)"
        },
        reasoning: {
          type: "string",
          description: "Brief explanation for the score (1-2 sentences)"
        }
      },
      required: %w[score reasoning]
    }
  }.freeze

  def build_prompt
    parts = []
    parts << "POST TITLE: #{@comment.post.title}" if @comment.post&.title.present?
    parts << "COMMENTER: #{@comment.user.display_name}"
    parts << ""
    parts << "COMMENT:"
    parts << @comment.body.truncate(3000)
    parts.join("\n")
  end

  def extract_tool_input(response)
    tool_use = response[:tool_use]&.first
    raise "No moderate_comment response from LLM" unless tool_use

    input = tool_use[:input]
    input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys
  end
end
