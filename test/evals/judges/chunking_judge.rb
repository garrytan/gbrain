# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

class ChunkingJudge
  MODEL = AnthropicAdapter::MODEL_SONNET

  CRITERIA = {
    topic_coherence: {
      description: "Does each chunk stay focused on a single topic or closely related ideas?",
      weight: 0.35
    },
    boundary_quality: {
      description: "Do chunks break at natural transition points (paragraph, topic, or section boundaries)?",
      weight: 0.35
    },
    context_completeness: {
      description: "Can each chunk be understood on its own without needing adjacent chunks?",
      weight: 0.30
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    topic_coherence: 0.5,
    boundary_quality: 0.5,
    context_completeness: 0.4
  }.freeze

  def initialize(model: EvalJudgeTier.structural_model)
    @model = model
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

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
    text = test_case["text"] || ""
    strategy = result[:strategy] || "unknown"
    chunks = result[:chunks] || []
    topic_hints = test_case["topic_hints"] || []

    topic_hints_text = if topic_hints.any?
      topic_hints.map.with_index(1) { |hint, i| "#{i}. #{hint}" }.join("\n")
    else
      "(none provided)"
    end

    chunks_text = chunks.each_with_index.map { |chunk, i|
      "--- Chunk #{i + 1} (#{chunk.split(/\s+/).length} words) ---\n#{chunk}"
    }.join("\n\n")

    <<~PROMPT
      You are evaluating the quality of text chunking for a RAG (Retrieval-Augmented Generation) system.

      A text chunking algorithm split an article into #{chunks.length} chunks. Your job is to evaluate how well the chunks preserve semantic structure and topic coherence.

      ## CHUNKING STRATEGY
      #{strategy}

      ## ORIGINAL TEXT (for reference)
      #{text.truncate(3000)}

      ## EXPECTED TOPICS IN THE TEXT
      #{topic_hints_text}

      ## CHUNKS PRODUCED
      #{chunks_text}

      ## SCORING CRITERIA

      Rate each criterion from 0.0 to 1.0:

      **1. topic_coherence** (0.0-1.0):
      Does each chunk stay focused on a single topic or closely related ideas?
      - 1.0: Every chunk is about one clear topic. No chunk mixes unrelated subjects.
      - 0.7: Most chunks are topically coherent, occasional mixing of loosely related topics.
      - 0.5: Some chunks mix 2+ distinct topics or cut mid-argument.
      - 0.3: Many chunks are incoherent — sentences from different topics jumbled together.
      - 0.0: Chunks appear random with no topical organization.

      **2. boundary_quality** (0.0-1.0):
      Do chunks break at natural transition points?
      - 1.0: Every split is at a paragraph boundary or clear topic transition.
      - 0.7: Most splits at good boundaries, occasionally mid-paragraph but at sentence end.
      - 0.5: Some splits mid-sentence or at awkward points within a paragraph.
      - 0.3: Many splits at awkward points — mid-sentence, mid-argument.
      - 0.0: Splits appear random — words cut in half, sentences fragmented.

      **3. context_completeness** (0.0-1.0):
      Can each chunk be understood on its own?
      - 1.0: Every chunk is self-contained — a reader could understand it without seeing other chunks.
      - 0.7: Most chunks are understandable, some reference prior context but still make sense.
      - 0.5: Some chunks require adjacent chunks to make sense (dangling references, incomplete arguments).
      - 0.3: Many chunks are fragments that only make sense with surrounding context.
      - 0.0: Most chunks are incomprehensible in isolation.

      Respond with ONLY a JSON object:
      {"topic_coherence": X.X, "boundary_quality": X.X, "context_completeness": X.X}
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
      max_tokens: 200,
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
    Rails.logger.error("ChunkingJudge API error: #{e.message}")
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
