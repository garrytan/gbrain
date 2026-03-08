# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# ImageConceptJudge uses LLM-as-judge to evaluate image concept quality
# Evaluates whether concepts are visceral, specific, and article-relevant
#
# Two evaluation layers:
#   1. Sonnet scores 5 structural criteria (visceral_specificity, etc.)
#   2. Art Director persona (Opus) gives a holistic critique-then-score
#      following the same PERSONA_JUDGES pattern as PostGenerationJudge.
#
# Persona judges run in parallel threads and merge scores into the result.
class ImageConceptJudge
  MODEL = AnthropicAdapter::MODEL_SONNET
  OPUS_MODEL = AnthropicAdapter::MODEL_OPUS

  # ┌──────────────────────────────────────────────────────────────┐
  # │  PERSONA_JUDGES — Opus-powered persona evaluations          │
  # │  Each persona gets its own LLM call + critique.             │
  # │  To add a new persona:                                      │
  # │    1. Write build_<name>_prompt method                      │
  # │    2. Add entry to PERSONA_JUDGES hash                      │
  # │    3. Add to CRITERIA + DEFAULT_THRESHOLDS                  │
  # │    4. Add <name>: 0.X to YAML test cases                    │
  # └──────────────────────────────────────────────────────────────┘
  PERSONA_JUDGES = {
    art_director_approval: {
      prompt_method: :build_art_director_prompt,
      model: OPUS_MODEL,
      max_tokens: 1500,
      excluded_article_types: []
    }
  }.freeze

  CRITERIA = {
    visceral_specificity: {
      description: "Concepts use SPECIFIC, PHYSICAL, TANGIBLE details — real locations, objects, textures, lighting, postures. Not abstract metaphors or corporate imagery.",
      weight: 0.25
    },
    emotional_punch: {
      description: "Concepts create immediate emotional impact through visual tension and contrast — wealth/poverty, order/chaos, safety/danger. The image would stop you mid-scroll.",
      weight: 0.20
    },
    article_relevance: {
      description: "Concepts are specific to THIS article's subject matter, people, places, or themes. Could not be reused for a generic article on a different topic.",
      weight: 0.15
    },
    renderability: {
      description: "An image generation model (GPT Image 1.5) could actually render this. Clear composition, not too many elements, physically plausible scene.",
      weight: 0.10
    },
    concept_diversity: {
      description: "The 3 concepts take genuinely different visual angles on the article's themes. Not slight variations of the same scene.",
      weight: 0.10
    },
    art_director_approval: {
      description: "A legendary magazine art director would consider featuring this concept. Critique-then-score: does it have a single powerful metaphor, magazine-cover composition, and emotional immediacy?",
      weight: 0.20
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    visceral_specificity: 0.7,
    emotional_punch: 0.6,
    article_relevance: 0.7,
    renderability: 0.7,
    concept_diversity: 0.6,
    art_director_approval: 0.6
  }.freeze

  def initialize(model: EvalJudgeTier.structural_model)
    @model = model
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

  # Evaluate generated concepts against quality criteria
  # @param concepts [Array<String>] The generated concept strings
  # @param article_text [String] The source article text
  # @param criteria [Hash] Optional threshold overrides
  # @return [Hash] { passed:, scores:, failures:, raw_response:, persona_critiques: }
  def evaluate(concepts, article_text, criteria = {})
    thresholds = DEFAULT_THRESHOLDS.merge(criteria.transform_keys(&:to_sym))

    # Sonnet judges the structural criteria
    prompt = build_evaluation_prompt(concepts, article_text)

    EvalLogger.llm_start("ImageConceptJudge") if defined?(EvalLogger) && EvalLogger.enabled?
    start = Time.current

    response = call_judge(prompt)

    if defined?(EvalLogger) && EvalLogger.enabled?
      EvalLogger.llm_output({ content: response }, duration_ms: ((Time.current - start) * 1000).round)
      EvalLogger.llm_complete("ImageConceptJudge", duration_s: (Time.current - start).round(1))
    end

    scores = parse_scores(response)

    # Evaluate persona judges in parallel (Opus-powered, critique-before-score)
    persona_critiques = {}
    persona_threads = PERSONA_JUDGES.map do |criterion, config|
      Thread.new(criterion, config) do |crit, cfg|
        persona_model = EvalJudgeTier.persona_model
        persona_prompt = send(cfg[:prompt_method], concepts, article_text)
        persona_response = call_judge(persona_prompt, model: persona_model, max_tokens: cfg[:max_tokens])
        [crit, parse_scores(persona_response), extract_persona_critique(persona_response)]
      end
    end

    failures = []
    persona_threads.each do |thread|
      criterion, persona_scores, critique = thread.value
      if persona_scores[criterion]
        scores[criterion] = persona_scores[criterion]
      else
        # Hard fail: persona returned no score (API failure, malformed response)
        failures << {
          criterion: criterion,
          score: 0.0,
          threshold: thresholds[criterion] || 0.5,
          description: "#{EvalJudgeTier.persona_model} persona judge #{criterion} returned no score (API may have failed)"
        }
      end
      persona_critiques[criterion] = critique
    end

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
      raw_response: response,
      persona_critiques: persona_critiques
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

  def build_art_director_prompt(concepts, article_text)
    concepts_text = concepts.each_with_index.map { |c, i| "Concept #{i + 1}: #{c}" }.join("\n\n")

    <<~PROMPT
      You are a legendary magazine art director. You've commissioned covers for The New Yorker,
      The Atlantic, and The Economist for 30 years. You've seen thousands of concept pitches.
      You know instantly whether a concept has "it" — that quality that makes someone stop,
      look, think, and feel.

      An illustrator has pitched you these concepts for an article. Read the article first,
      then CRITIQUE each concept honestly before scoring.

      ## THE ARTICLE:
      #{article_text.truncate(4000)}

      ## PITCHED CONCEPTS:
      #{concepts_text}

      ## YOUR REVIEW PROCESS:

      For each concept, answer these questions in your critique:
      1. THE SINGLE-METAPHOR TEST: Is there ONE clear visual idea, or is it cluttered with
         multiple competing symbols? A New Yorker cover has ONE thing going on.
      2. THE THUMBNAIL TEST: Would this read at 400px wide on a phone screen? If the concept
         needs a 27" monitor to appreciate, it fails.
      3. THE MAGAZINE COVER TEST: Would you put this on the cover of a prestige magazine?
         Not "is it good enough" — would you be PROUD of it?
      4. THE SPECIFICITY TEST: Could you hand this brief to an illustrator and get back
         roughly what you imagined? Or is it so vague they'd have to invent the concept themselves?
      5. THE "ONLY THIS ARTICLE" TEST: Could this concept work for a different article on a
         similar topic? If yes, it's too generic.

      ## YOUR SCORING:
      After your critique, score the overall set of concepts:
      - 0.25 = Stock photo energy. Generic, safe, forgettable. Would never make it past my desk.
      - 0.50 = Has a kernel of an idea but muddled execution. "Go back and try again."
      - 0.60 = Decent. I wouldn't be embarrassed, but I wouldn't be excited either.
      - 0.70 = Good. I'd consider running one of these. Shows real visual thinking.
      - 0.85 = Excellent. I'd feature this. It captures the article's essence with visual wit.
      - 1.00 = Cover-worthy. This concept elevates the article. I'm stealing this idea.

      Write your critique FIRST (be specific — reference the concepts by number), then end with:
      {"art_director_approval": X}
    PROMPT
  end

  def call_judge(prompt, model: @model, max_tokens: 500)
    response = @client.messages.create(
      model: model,
      max_tokens: max_tokens,
      messages: [{ role: "user", content: prompt }]
    )
    EvalCostTracker.record(model, response.usage.input_tokens, response.usage.output_tokens) if defined?(EvalCostTracker)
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

  def extract_persona_critique(response)
    json_match = response.match(/\{[^}]+\}/)
    return nil unless json_match

    critique = response[0...json_match.begin(0)].strip
    critique.presence
  end
end
