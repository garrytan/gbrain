# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# SourceFinderJudge uses LLM-as-judge to evaluate PostSourceFinderService
# output quality. Sonnet evaluates across 4 criteria: source relevance,
# cluster coherence, editorial value, and scoring accuracy.
#
# Since v1.15, assembly is deterministic (Perplexity + metadata fetch, no LLM
# clustering). The judge is primarily useful when testing with real Perplexity
# API calls (PROMPT_EVAL=1) to evaluate prompt quality.
class SourceFinderJudge
  MODEL = AnthropicAdapter::MODEL_SONNET

  CRITERIA = {
    source_relevance: {
      description: "Are the articles correctly grouped by topic/angle? Each cluster should contain articles that genuinely belong together — not random groupings. Articles about different topics should NOT be in the same cluster.",
      weight: 0.25
    },
    cluster_coherence: {
      description: "Does each cluster have a clear, specific headline and angle? Is the 'why_interesting' explanation useful? Would an editor immediately understand the story angle from the cluster metadata?",
      weight: 0.25
    },
    editorial_value: {
      description: "Are the editorial briefs actionable? Do they tell an editor HOW to use the sources — not just that they exist? Do evidence_preview entries have meaningful key_quotes that support the story angle?",
      weight: 0.25
    },
    scoring_accuracy: {
      description: "Are worthiness scores well-calibrated? High-relevance clusters with strong evidence deserve 80+. Marginal or tangential clusters should score below 50. The score spread should differentiate valuable from low-value clusters.",
      weight: 0.25
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    source_relevance: 0.6,
    cluster_coherence: 0.6,
    editorial_value: 0.5,
    scoring_accuracy: 0.5
  }.freeze

  def initialize(model: EvalJudgeTier.structural_model)
    @model = model
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

  # Evaluate clustering output against quality criteria
  # @param test_case [Hash] The YAML test case data (query, articles, known_low_value_articles)
  # @param result [Hash] The clustering output { "clusters" => [...], "query" => ..., "article_count" => ... }
  # @param criteria [Hash] Optional threshold overrides
  # @return [Hash] { passed:, scores:, failures:, raw_response: }
  def evaluate(test_case, result, criteria = {})
    criteria_sym = criteria.transform_keys(&:to_sym)
    thresholds = DEFAULT_THRESHOLDS.merge(criteria_sym)

    criteria_to_check = criteria_sym.any? ? criteria_sym.keys : CRITERIA.keys

    prompt = build_evaluation_prompt(test_case, result)
    response = call_judge(prompt)
    scores = parse_scores(response)

    failures = []
    scores.each do |criterion, score|
      next unless criteria_to_check.include?(criterion)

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

  def build_evaluation_prompt(test_case, result)
    query = test_case["query"] || ""
    articles = test_case["articles"] || []
    low_value_indices = test_case["known_low_value_articles"] || []
    clusters = result["clusters"] || result[:clusters] || []

    articles_text = articles.map.with_index(1) do |a, i|
      low_value = low_value_indices.include?(i) ? " [KNOWN LOW-VALUE]" : ""
      "#{i}. \"#{a['title']}\"#{low_value} — #{a['summary'].to_s.truncate(150)}"
    end.join("\n")

    clusters_json = JSON.pretty_generate(clusters)

    <<~PROMPT
      You are evaluating a source-clustering system's output. The system received
      a query (article idea) and a set of candidate articles, then used an LLM to
      cluster them into scored editorial story angles.

      Rate each criterion 0.0 to 1.0.

      ## QUERY (Article Idea)
      #{query}

      ## CANDIDATE ARTICLES (input to the system)
      #{articles_text}

      Articles marked [KNOWN LOW-VALUE] are intentionally irrelevant or tangential.
      The system should NOT group these into high-scoring clusters.

      ## CLUSTERING OUTPUT
      #{clusters_json}

      ## SCORING INSTRUCTIONS

      **1. source_relevance** (0.0-1.0):
      - 1.0: Every cluster groups articles that genuinely belong together by topic/angle. No random groupings. Low-value articles are absent from high-scoring clusters.
      - 0.5: Most groupings make sense but 1-2 articles are misclustered (wrong group or irrelevant article in a high-value cluster).
      - 0.0: Clusters are random or group unrelated articles together. Low-value articles appear in high-scoring clusters.

      **2. cluster_coherence** (0.0-1.0):
      - 1.0: Each cluster has a sharp, specific headline that captures the angle. The why_interesting explanation is genuinely useful — not generic filler. An editor would immediately understand what this cluster is about.
      - 0.5: Headlines are present but generic ("Related Articles", "Policy News"). Why_interesting is vague.
      - 0.0: Headlines are missing or misleading. Why_interesting is absent or doesn't match the actual articles.

      **3. editorial_value** (0.0-1.0):
      - 1.0: Editorial briefs are actionable — they tell the editor HOW to use the sources (which to lead with, what angle to take, what quote to pull). Evidence_preview entries have meaningful key_quotes that support the story angle.
      - 0.5: Editorial briefs exist but are generic ("use these sources for your article"). Key_quotes are present but not particularly illuminating.
      - 0.0: Editorial briefs are missing, empty, or useless. No key_quotes or quotes are irrelevant.

      **4. scoring_accuracy** (0.0-1.0):
      - 1.0: Worthiness scores are well-calibrated. Clusters with highly relevant, evidence-rich articles score 80+. Tangential or marginal clusters score 30-50. Low-value-only clusters score below 40. Clear score spread between strong and weak clusters.
      - 0.5: Scores are present but poorly calibrated — everything scores similarly (no discrimination) or irrelevant clusters get high scores.
      - 0.0: Scores are inverted (low-value clusters scored higher than high-value) or all scores are identical.

      Respond with ONLY a JSON object:
      {"source_relevance": X, "cluster_coherence": X, "editorial_value": X, "scoring_accuracy": X}
    PROMPT
  end

  def call_judge(prompt)
    messages = [{ role: "user", content: prompt }]

    if defined?(EvalLogger)
      EvalLogger.llm_input(system: nil, messages: messages)
    end

    start_time = Time.current
    response = @client.messages.create(
      model: @model,
      max_tokens: 500,
      messages: messages
    )
    EvalCostTracker.record(@model, response.usage.input_tokens, response.usage.output_tokens) if defined?(EvalCostTracker)

    text = response.content.first.text
    duration = Time.current - start_time

    if defined?(EvalLogger)
      EvalLogger.llm_output(
        { content: text, usage: { input_tokens: response.usage&.input_tokens, output_tokens: response.usage&.output_tokens } },
        duration_ms: (duration * 1000).round
      )
    end

    text
  rescue => e
    Rails.logger.error("SourceFinderJudge API error: #{e.message}")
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
