# frozen_string_literal: true

# ImageConceptJudge uses LLM-as-judge to evaluate image concept quality
# Evaluates whether concepts are visceral, specific, and article-relevant
class ImageConceptJudge
  MODEL = "claude-sonnet-4-20250514"

  CRITERIA = {
    visceral_specificity: {
      description: "Concepts use SPECIFIC, PHYSICAL, TANGIBLE details — real locations, objects, textures, lighting, postures. Not abstract metaphors or corporate imagery.",
      weight: 0.30
    },
    emotional_punch: {
      description: "Concepts create immediate emotional impact through visual tension and contrast — wealth/poverty, order/chaos, safety/danger. The image would stop you mid-scroll.",
      weight: 0.25
    },
    article_relevance: {
      description: "Concepts are specific to THIS article's subject matter, people, places, or themes. Could not be reused for a generic article on a different topic.",
      weight: 0.20
    },
    renderability: {
      description: "An image generation model (GPT Image 1.5) could actually render this. Clear composition, not too many elements, physically plausible scene.",
      weight: 0.15
    },
    concept_diversity: {
      description: "The 3 concepts take genuinely different visual angles on the article's themes. Not slight variations of the same scene.",
      weight: 0.10
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    visceral_specificity: 0.7,
    emotional_punch: 0.6,
    article_relevance: 0.7,
    renderability: 0.7,
    concept_diversity: 0.6
  }.freeze

  def initialize(model: MODEL)
    @model = model
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

  # Evaluate generated concepts against quality criteria
  # @param concepts [Array<String>] The generated concept strings
  # @param article_text [String] The source article text
  # @param criteria [Hash] Optional threshold overrides
  # @return [Hash] { passed:, scores:, failures:, raw_response: }
  def evaluate(concepts, article_text, criteria = {})
    thresholds = DEFAULT_THRESHOLDS.merge(criteria.transform_keys(&:to_sym))

    prompt = build_evaluation_prompt(concepts, article_text)

    EvalLogger.llm_start("ImageConceptJudge") if defined?(EvalLogger) && EvalLogger.enabled?
    start = Time.current

    response = call_judge(prompt)

    if defined?(EvalLogger) && EvalLogger.enabled?
      EvalLogger.llm_output({ content: response }, duration_ms: ((Time.current - start) * 1000).round)
      EvalLogger.llm_complete("ImageConceptJudge", duration_s: (Time.current - start).round(1))
    end

    scores = parse_scores(response)

    failures = []
    scores.each do |criterion, score|
      threshold = thresholds[criterion] || 0.5
      if score < threshold
        failures << {
          criterion: criterion,
          score: score,
          threshold: threshold,
          description: CRITERIA[criterion]&.fetch(:description, "")
        }
      end
    end

    {
      passed: failures.empty?,
      scores: scores,
      failures: failures,
      raw_response: response
    }
  end

  private

  def build_evaluation_prompt(concepts, article_text)
    concepts_text = concepts.each_with_index.map { |c, i| "Concept #{i + 1}: #{c}" }.join("\n\n")

    <<~PROMPT
      You are evaluating AI-generated image concepts for a blog post illustration. Rate each criterion 0.0 to 1.0.

      ## SOURCE ARTICLE (truncated):
      #{article_text.truncate(4000)}

      ## GENERATED CONCEPTS:
      #{concepts_text}

      ## SCORING CRITERIA:

      **1. visceral_specificity** (0.0-1.0):
      Do the concepts use SPECIFIC, PHYSICAL, TANGIBLE details?
      - Score 1.0: Names real locations, objects, materials, textures, lighting conditions, body postures. You can SEE it.
      - Score 0.7: Mostly specific with some vague elements
      - Score 0.4: Mix of specific and abstract/generic
      - Score 0.0: Abstract metaphors ("bridge connecting two worlds"), corporate imagery ("diverse team at table")

      GOOD example: "A fenced-off, half-built apartment building with a construction sign reading CANCELLED — FEES TOO HIGH, while workers in hard hats stand idle by a silent crane"
      BAD example: "A symbolic representation of the housing crisis through interconnected geometric shapes"

      **2. emotional_punch** (0.0-1.0):
      Would this image stop you mid-scroll? Does it create emotional impact through visual contrast?
      - Score 1.0: Immediate gut reaction. Visual tension between opposing forces (wealth/poverty, safety/danger, hope/despair)
      - Score 0.7: Compelling scene with some emotional weight
      - Score 0.4: Interesting but doesn't provoke strong feeling
      - Score 0.0: Bland, corporate, or purely informational

      **3. article_relevance** (0.0-1.0):
      Are these concepts specific to THIS article, not generic?
      - Score 1.0: References specific themes, people, places, or arguments unique to this article
      - Score 0.7: Clearly related to article topic but could apply to similar articles
      - Score 0.4: Generic to the broad topic (e.g., "housing" in general)
      - Score 0.0: Could illustrate any article on any topic

      **4. renderability** (0.0-1.0):
      Can an image generation model actually produce this?
      - Score 1.0: Clear composition, reasonable number of elements, physically plausible
      - Score 0.7: Ambitious but achievable, may need some interpretation
      - Score 0.4: Very complex scene with many specific elements that might not render well
      - Score 0.0: Impossible or contradictory visual requirements

      **5. concept_diversity** (0.0-1.0):
      Do the concepts take different visual approaches?
      - Score 1.0: Each concept is a genuinely different scene, angle, or metaphor
      - Score 0.7: Different but share some visual elements
      - Score 0.4: Variations on the same basic scene
      - Score 0.0: Nearly identical concepts
      - If fewer than 2 concepts: score 0.0

      Respond with ONLY a JSON object:
      {"visceral_specificity": X, "emotional_punch": X, "article_relevance": X, "renderability": X, "concept_diversity": X}
    PROMPT
  end

  def call_judge(prompt, model: @model, max_tokens: 500)
    response = @client.messages.create(
      model: model,
      max_tokens: max_tokens,
      messages: [{ role: "user", content: prompt }]
    )
    response.content.first.text
  rescue => e
    Rails.logger.error("ImageConceptJudge API error: #{e.message}")
    "{}"
  end

  def parse_scores(response)
    json_match = response.match(/\{[^}]+\}/)
    return {} unless json_match

    parsed = JSON.parse(json_match[0], symbolize_names: true)
    parsed.transform_values(&:to_f)
  rescue JSON::ParserError
    {}
  end
end
