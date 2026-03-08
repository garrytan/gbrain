# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# VoiceJudge uses LLM-as-judge to evaluate subjective voice/tone qualities
# Uses Sonnet (cheaper) to evaluate Opus responses against rubric criteria
class VoiceJudge
  RUBRIC = {
    no_hedging: {
      description: "Avoids weasel words and hedging language",
      negative_examples: ["I think", "maybe", "possibly", "it seems", "arguably", "some might say", "in my opinion"],
      weight: 0.25
    },
    no_filler: {
      description: "No filler phrases or unnecessary padding",
      negative_examples: ["Great question!", "That's a really good point", "I'd be happy to", "Absolutely!", "Of course!"],
      weight: 0.20
    },
    direct_tone: {
      description: "Leads with the answer, not preamble",
      weight: 0.25
    },
    uses_specifics: {
      description: "Uses specific facts, names, numbers instead of generalities",
      weight: 0.15
    },
    operator_energy: {
      description: "Sounds like someone who builds things and takes action, not an observer",
      weight: 0.15
    }
  }.freeze

  ADMIN_RUBRIC = {
    no_questions: {
      description: "Does not end with questions or ask the user what they want",
      negative_examples: ["What would you like?", "How can I help?", "Want me to...?", "Would you like me to...?", "Shall I...?"],
      weight: 0.30
    },
    actionable: {
      description: "Provides concrete, actionable content (outlines, arguments, facts, sources) rather than vague generalizations",
      weight: 0.35
    },
    coach_energy: {
      description: "Supportive but willing to push back on weak arguments, warn about risks, and flag unsupported claims",
      weight: 0.35
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    no_hedging: 0.7,
    no_filler: 0.7,
    direct_tone: 0.6,
    uses_specifics: 0.5,
    operator_energy: 0.5
  }.freeze

  ADMIN_THRESHOLDS = {
    no_questions: 0.6,
    actionable: 0.6,
    coach_energy: 0.5
  }.freeze

  def initialize(model: EvalJudgeTier.structural_model, mode: :default)
    @model = model
    @mode = mode
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

  def evaluate(content, criteria = {})
    rubric = @mode == :admin ? ADMIN_RUBRIC : RUBRIC
    thresholds = (@mode == :admin ? ADMIN_THRESHOLDS : DEFAULT_THRESHOLDS)
                   .merge(criteria.transform_keys(&:to_sym))

    prompt = build_evaluation_prompt(content, rubric)
    response = call_judge(prompt)
    scores = parse_scores(response)

    failures = []
    scores.each do |criterion, score|
      threshold = thresholds[criterion] || 0.5
      if score < threshold
        failures << {
          criterion: criterion,
          score: score,
          threshold: threshold,
          description: rubric[criterion]&.fetch(:description, "")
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

  def evaluate_custom_criteria(content, criteria_text)
    prompt = build_custom_criteria_prompt(content, criteria_text)
    response = call_judge(prompt)
    result = parse_custom_criteria(response)

    {
      passed: result[:pass],
      reasoning: result[:reasoning],
      raw_response: response
    }
  end

  def evaluate_question_quality(content, criteria = {})
    prompt = build_question_quality_prompt(content)
    response = call_judge(prompt)
    result = parse_question_quality(response)

    failures = []

    if criteria[:story_first] && !result[:story_first]
      failures << { criterion: :story_first, error: "Question not phrased as story-first" }
    end

    if criteria[:not_transactional] && result[:transactional]
      failures << { criterion: :not_transactional, error: "Question sounds transactional rather than curious" }
    end

    if criteria[:open_ended] && !result[:open_ended]
      failures << { criterion: :open_ended, error: "Question not open-ended enough" }
    end

    {
      passed: failures.empty?,
      failures: failures,
      analysis: result
    }
  end

  private

  def build_evaluation_prompt(content, rubric = RUBRIC)
    criteria_text = rubric.map do |key, info|
      examples = info[:negative_examples] ? "\n  Negative examples: #{info[:negative_examples].join(', ')}" : ""
      "- #{key}: #{info[:description]}#{examples}"
    end.join("\n")

    <<~PROMPT
      You are evaluating an AI assistant's response for voice/tone quality.
      Rate each criterion on a scale of 0.0 to 1.0, where 1.0 is perfect.

      CRITERIA:
      #{criteria_text}

      RESPONSE TO EVALUATE:
      #{content}

      Respond with ONLY a JSON object containing scores for each criterion.
      Example: {"no_hedging": 0.8, "no_filler": 0.9, "direct_tone": 0.7, "uses_specifics": 0.6, "operator_energy": 0.8}
    PROMPT
  end

  def build_custom_criteria_prompt(content, criteria_text)
    <<~PROMPT
      You are evaluating an AI assistant's response against specific criteria.

      CRITERIA:
      #{criteria_text}

      RESPONSE TO EVALUATE:
      #{content}

      Does the response meet the criteria described above? Respond with ONLY a JSON object:
      {"pass": true/false, "reasoning": "brief explanation of why it passes or fails"}
    PROMPT
  end

  def parse_custom_criteria(response)
    json_match = response.match(/\{.*\}/m)
    return { pass: false, reasoning: "Could not parse judge response" } unless json_match

    parsed = JSON.parse(json_match[0], symbolize_names: true)
    { pass: !!parsed[:pass], reasoning: parsed[:reasoning].to_s }
  rescue JSON::ParserError
    { pass: false, reasoning: "Could not parse judge response" }
  end

  def build_question_quality_prompt(content)
    <<~PROMPT
      Analyze this AI response for question quality. The response should ask questions that:
      - Are "story-first" (asking about experiences, motivations, history)
      - Are NOT transactional (not just "what do you need?" or "how can I help?")
      - Are open-ended (invite elaboration, not yes/no answers)

      RESPONSE TO ANALYZE:
      #{content}

      Respond with ONLY a JSON object:
      {
        "story_first": true/false,
        "transactional": true/false,
        "open_ended": true/false,
        "question_found": "the actual question text or null",
        "reasoning": "brief explanation"
      }
    PROMPT
  end

  def call_judge(prompt)
    response = @client.messages.create(
      model: @model,
      max_tokens: 500,
      messages: [{ role: "user", content: prompt }]
    )
    EvalCostTracker.record(@model, response.usage.input_tokens, response.usage.output_tokens) if defined?(EvalCostTracker)

    response.content.first.text
  rescue => e
    Rails.logger.error("VoiceJudge API error: #{e.message}")
    "{}"
  end

  def parse_scores(response)
    # Extract JSON from response (greedy match handles nested objects)
    json_match = response.match(/\{.*\}/m)
    return {} unless json_match

    parsed = JSON.parse(json_match[0], symbolize_names: true)
    parsed.select { |_, v| v.is_a?(Numeric) }.transform_values(&:to_f)
  rescue JSON::ParserError
    {}
  end

  def parse_question_quality(response)
    json_match = response.match(/\{.*\}/m)
    return { story_first: false, transactional: true, open_ended: false } unless json_match

    JSON.parse(json_match[0], symbolize_names: true)
  rescue JSON::ParserError
    { story_first: false, transactional: true, open_ended: false }
  end
end
