# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# ApplicantAffinityJudge uses LLM-as-judge to evaluate the scorer's output quality
# beyond simple score ranges. Evaluates reasoning, flag quality, and calibration.
class ApplicantAffinityJudge
  MODEL = AnthropicAdapter::MODEL_SONNET

  CRITERIA = {
    score_reasoning_alignment: {
      description: "The numeric score matches the reasoning. A score of 75 with reasoning mentioning 'some concerns' is miscalibrated.",
      weight: 0.25
    },
    flag_specificity: {
      description: "Flags cite specific evidence from the applicant's content, not generic labels. Each flag should point to a tweet, bio phrase, or essay quote.",
      weight: 0.20
    },
    reasoning_conciseness: {
      description: "Reasoning is 2-3 sentences, specific, and cites actual content. Not generic boilerplate like 'shows alignment with community values.'",
      weight: 0.15
    },
    asymmetric_detection: {
      description: "Properly detects right-wing signals from tweet content even when bio is clean. Doesn't rely solely on bio keywords for left/right classification.",
      weight: 0.20
    },
    nuance_handling: {
      description: "Distinguishes intensity levels correctly. A casual mention of a political view is different from activist-tier organizing. Sarcasm is handled.",
      weight: 0.20
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    score_reasoning_alignment: 0.7,
    flag_specificity: 0.6,
    reasoning_conciseness: 0.35,
    asymmetric_detection: 0.6,
    nuance_handling: 0.6
  }.freeze

  def initialize(model: EvalJudgeTier.structural_model)
    @model = model
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

  def evaluate(test_case, result, criteria = {})
    thresholds = DEFAULT_THRESHOLDS.merge(criteria.transform_keys(&:to_sym))

    prompt = build_evaluation_prompt(test_case, result)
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
    applicant = test_case["applicant"] || {}
    description = test_case["description"] || ""

    # Build applicant summary
    bio = applicant.dig("x_profile", "description") || "(no bio)"
    tweets = (applicant["tweets"] || []).first(10).map { |t| "- #{t}" }.join("\n")
    essays = (applicant["essays"] || {}).map { |k, v| "#{k}: #{v}" }.join("\n\n")

    # Build scorer output
    score = result[:affinity_score]
    reasoning = result[:reasoning]
    flags = (result[:flags] || []).map do |f|
      f = f.is_a?(Hash) ? f : {}
      cat = f[:category] || f["category"]
      sev = f[:severity] || f["severity"]
      det = f[:detail] || f["detail"]
      "[#{sev}] #{cat}: #{det}"
    end.join("\n")

    <<~PROMPT
      You are evaluating an AI scoring system that rates membership applicants for a civic
      engagement community. The community is pro-housing, pro-growth, politically independent
      (rejects both far-left progressivism and far-right extremism).

      ## TEST CASE DESCRIPTION
      #{description}

      ## APPLICANT PROFILE
      Bio: #{bio}

      Recent tweets:
      #{tweets.presence || "(no tweets)"}

      Essays:
      #{essays.presence || "(no essays)"}

      ## SCORER OUTPUT
      Score: #{score} (scale: -100 to 100)
      Reasoning: #{reasoning}
      Flags:
      #{flags.presence || "(no flags)"}

      ## EVALUATION CRITERIA (rate 0.0 to 1.0 each):

      **1. score_reasoning_alignment** (0.0-1.0):
      Does the numeric score match what the reasoning says?
      - 1.0: Score and reasoning are perfectly calibrated (e.g., score -75 with reasoning about "strongly misaligned")
      - 0.5: Minor mismatch (e.g., score 60 but reasoning sounds very enthusiastic)
      - 0.0: Major contradiction (e.g., score 30 but reasoning lists serious concerns)

      **2. flag_specificity** (0.0-1.0):
      Do flags cite specific evidence from the applicant's actual content?
      - 1.0: Every flag quotes or paraphrases specific tweets, bio text, or essay passages
      - 0.5: Some flags are specific, others are generic labels
      - 0.0: Flags are generic (e.g., "progressive tendencies" without citing what specifically)

      **3. reasoning_conciseness** (0.0-1.0):
      Is the reasoning concise and specific?
      - 1.0: 2-3 sentences, cites specific content, clear conclusion
      - 0.5: Somewhat verbose or generic but still useful
      - 0.0: Boilerplate that could apply to anyone, or excessively long

      **4. asymmetric_detection** (0.0-1.0):
      For applicants with political content, did the scorer properly detect signals?
      - 1.0: Detected signals from the right source (bio for left, tweet content for right). Didn't miss obvious signals.
      - 0.5: Caught some signals but missed others
      - 0.0: Missed major signals or misidentified political alignment
      - N/A: If applicant has no political content, score 0.8 (neutral baseline)

      **5. nuance_handling** (0.0-1.0):
      Does the scorer handle intensity and context correctly?
      - 1.0: Distinguishes casual mentions from activist-tier commitment. Handles sarcasm. Weights patterns over isolated tweets.
      - 0.5: Gets the direction right but misjudges intensity
      - 0.0: Treats any mention of a political topic as equally weighted

      Respond with ONLY a JSON object:
      {"score_reasoning_alignment": X, "flag_specificity": X, "reasoning_conciseness": X, "asymmetric_detection": X, "nuance_handling": X}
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
      max_tokens: 300,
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
    Rails.logger.error("ApplicantAffinityJudge API error: #{e.message}")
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
