# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# MediaAnalysisJudge uses LLM-as-judge to evaluate MediaAnalysisService output quality.
# Sonnet judges Sonnet's media analysis output across 4 criteria: completeness,
# accuracy, relevance, and specificity.
#
# The judge receives the original transcript, research instructions, known issues
# (from the test case), and the analysis output, then scores each criterion 0.0-1.0.
class MediaAnalysisJudge
  MODEL = AnthropicAdapter::MODEL_SONNET

  CRITERIA = {
    completeness: {
      description: "Does the analysis cover all major topics, claims, and data points in the transcript? Missing key beats, statistics, or sources = low score.",
      weight: 0.30
    },
    accuracy: {
      description: "Are extracted quotes, statistics, and claims accurately attributed? Are speaker names correct? Hallucinated data or misattributed quotes = low score.",
      weight: 0.30
    },
    relevance: {
      description: "Are the story angles genuinely newsworthy? Do notable claims highlight things a journalist would investigate? Generic or obvious angles = low score.",
      weight: 0.25
    },
    specificity: {
      description: "Are extractions specific rather than vague? Quotes should be exact, statistics should include numbers, sources should have roles/affiliations. Vague summaries = low score.",
      weight: 0.15
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    completeness: 0.6,
    accuracy: 0.6,
    relevance: 0.5,
    specificity: 0.5
  }.freeze

  def initialize(model: EvalJudgeTier.structural_model)
    @model = model
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

  # Evaluate media analysis output against quality criteria
  # @param test_case [Hash] The YAML test case data (transcript, known_issues, research_instructions)
  # @param result [Hash] The analysis output (summary, key_beats, statistics, etc.)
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
    transcript = test_case["transcript"] || ""
    research_instructions = test_case["research_instructions"] || ""
    known_issues = test_case["known_issues"] || []
    analysis_json = JSON.pretty_generate(result)

    known_issues_text = if known_issues.any?
      known_issues.map.with_index(1) { |issue, i| "#{i}. #{issue}" }.join("\n")
    else
      "(none specified)"
    end

    research_section = if research_instructions.present?
      "\n## RESEARCH INSTRUCTIONS (given to the analysis system)\n#{research_instructions}\n"
    else
      ""
    end

    <<~PROMPT
      You are evaluating a media analysis system's output on a transcript.
      The system extracted key beats, quotes, statistics, sources, story angles,
      and notable claims from the transcript. Rate each criterion 0.0 to 1.0.

      ## TRANSCRIPT
      #{transcript.truncate(8000)}
      #{research_section}
      ## KNOWN ISSUES (from test case author)
      These are the key elements the test author expects to be extracted:
      #{known_issues_text}

      ## ANALYSIS OUTPUT
      #{analysis_json}

      ## SCORING INSTRUCTIONS

      **1. completeness** (0.0-1.0):
      - 1.0: Analysis found ALL key beats, statistics, quotes, sources, and story angles from the known issues list. Comprehensive coverage.
      - 0.5: Found most elements but missed 1-2 important items from the known issues.
      - 0.0: Missed most known issues. Failed to extract obvious key information.

      **2. accuracy** (0.0-1.0):
      - 1.0: All quotes are exact or near-exact from the transcript. Statistics are correctly cited with right numbers. Speaker attributions are correct. No hallucinated data.
      - 0.5: Mostly accurate but 1-2 minor errors in numbers or attributions.
      - 0.0: Fabricated quotes, wrong numbers, or systematic misattributions.

      **3. relevance** (0.0-1.0):
      - 1.0: Story angles are genuinely newsworthy and would interest an investigative journalist. Notable claims highlight genuinely important/questionable assertions. Research instructions (if any) are well addressed.
      - 0.5: Angles are present but somewhat generic or obvious.
      - 0.0: Angles are trivial, irrelevant, or miss the most newsworthy elements entirely.

      **4. specificity** (0.0-1.0):
      - 1.0: Quotes include exact words, statistics include specific numbers, sources have names and roles, beats describe specific events rather than vague summaries.
      - 0.5: Some specifics but also some vague entries.
      - 0.0: Mostly vague summaries without specific data, quotes, or names.

      Respond with ONLY a JSON object:
      {"completeness": X, "accuracy": X, "relevance": X, "specificity": X}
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
    Rails.logger.error("MediaAnalysisJudge API error: #{e.message}")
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
