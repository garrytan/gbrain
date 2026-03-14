# frozen_string_literal: true

# Lightweight article type classifier for reclassification.
# Uses Sonnet with structured tool output to classify a post into one of 8 article types.
#
# Unlike PostResearchService (full research pipeline), this does classification ONLY:
# reads the post's existing content and returns { article_type:, confidence:, notes: }.
#
#   ┌─────────────────────────────────────────────────────────┐
#   │  ContextClassifierService.classify(post)                │
#   │                                                         │
#   │  Input: post.title + post.body (truncated to 2000 chars)│
#   │  Model: Sonnet (fast, cheap)                            │
#   │  Output: { article_type:, confidence:, notes: }         │
#   │                                                         │
#   │  Used by: ClassifyPostJob (single + batch)              │
#   └─────────────────────────────────────────────────────────┘
class ContextClassifierService
  TOOL_NAME = "classify_article"

  def self.classify(post)
    new(post).classify
  end

  def initialize(post)
    @post = post
  end

  def classify
    return nil if @post.title.blank? && @post.body.blank?

    content = build_content

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    response = adapter.chat(
      system: system_prompt,
      messages: [{ role: "user", content: content }],
      tools: [classification_tool],
      tool_choice: { type: "tool", name: TOOL_NAME }
    )

    parse_response(response)
  rescue StandardError => e
    Rails.logger.error "[ContextClassifierService] Error classifying post #{@post.id}: #{e.class} #{e.message}"
    nil
  end

  private

  def build_content
    body_text = @post.body.is_a?(String) ? @post.body : @post.body&.to_plain_text
    [
      "Title: #{@post.title}",
      "Content: #{body_text&.truncate(2000)}"
    ].compact.join("\n\n")
  end

  def system_prompt
    "You are a content classifier for a civic engagement publication. " \
    "Classify the article into exactly one article type based on its content, " \
    "structure, and rhetorical approach. Choose the type that best describes " \
    "the article's ENGINE — what drives the piece forward."
  end

  def classification_tool
    {
      name: TOOL_NAME,
      description: "Classify an article into one of 8 article types.",
      input_schema: {
        type: "object",
        required: %w[article_type confidence notes],
        properties: {
          article_type: {
            type: "string",
            enum: PostGenerationCore::ARTICLE_TYPES,
            description: "The article type that best describes this piece. " \
                         "policy_argument = evidence-driven advocacy, specific CTA + mechanism. " \
                         "community_defense = personal voice, lived experience, crescendo manifesto. " \
                         "tech_vision = wonder/implications, builder excitement, vision closing. " \
                         "profile_piece = subject's humanity, telling details, human moment closing. " \
                         "expose_accountability = follow-the-money, name names, cite $ amounts. " \
                         "character_study = one revealing detail, contrast persona vs record. " \
                         "data_demolition = lead with THE number, dismantle narrative with data. " \
                         "satire_creative = humor as weapon, commit to the bit."
          },
          confidence: {
            type: "string",
            enum: %w[high medium low],
            description: "How confident are you? high = clearly one type, medium = could be 2 types " \
                         "but one is stronger, low = genuinely ambiguous."
          },
          notes: {
            type: "string",
            description: "Brief explanation of why this type was chosen (1-2 sentences)."
          }
        }
      }
    }
  end

  def parse_response(response)
    # AnthropicAdapter returns { tool_use: [{ id:, name:, input: {...} }] }
    tool_uses = response[:tool_use]
    return nil unless tool_uses.is_a?(Array) && tool_uses.any?

    input = tool_uses.first[:input] || tool_uses.first["input"]
    return nil unless input.is_a?(Hash)

    {
      article_type: input["article_type"] || input[:article_type],
      confidence: input["confidence"] || input[:confidence],
      notes: input["notes"] || input[:notes]
    }
  end
end
