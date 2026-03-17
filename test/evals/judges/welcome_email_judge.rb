# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# WelcomeEmailJudge uses LLM-as-judge to evaluate welcome email quality.
# Evaluates personalization, voice authenticity, question quality, brevity, and AI tells.
class WelcomeEmailJudge
  MODEL = AnthropicAdapter::MODEL_SONNET

  CRITERIA = {
    personalization_depth: {
      description: "Email references ONE specific thing from the applicant's essays — quality over quantity. A precise reference ('your 14-month ADU permit') scores high. A vague one ('your interest in housing') scores low.",
      weight: 0.20
    },
    voice_fidelity: {
      description: "Sounds like a busy founder typing on their phone. Brevity and directness ARE the voice. Not corporate, not warm, not AI assistant. Short, punchy, slightly challenging.",
      weight: 0.25
    },
    question_quality: {
      description: "The question IS the email — it's the centerpiece. Direct, challenging, specific to this applicant's essays. Not warm/inviting ('what do you think?') but pointed ('have you been to any school board meetings since?').",
      weight: 0.25
    },
    brevity: {
      description: "Right length for a busy person's email (50-70 words ideal, 30-120 acceptable). This is a text message, not a newsletter.",
      weight: 0.15
    },
    no_ai_tells: {
      description: "Zero banned AI writing patterns: no em dashes, no 'here's the kicker', no 'delve', no 'Dear', no 'Best regards', no numbered transitions, no sign-off block.",
      weight: 0.15
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    personalization_depth: 0.5,
    voice_fidelity: 0.7,
    question_quality: 0.7,
    brevity: 0.45,
    no_ai_tells: 0.75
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
    essays = (applicant["essays"] || {}).map { |k, v| "#{k}: #{v}" }.join("\n\n")

    subject = result[:subject]
    body = result[:body]
    word_count = body.to_s.split.size

    <<~PROMPT
      You are evaluating an AI-generated welcome email for a civic engagement community.
      The email should sound like a VERY busy founder typed it on their phone in 30 seconds.
      It should be short (50-70 words ideal), reference one specific thing from the applicant's
      essays, ask a direct challenging question, and end with a line inviting them to reply.

      This is NOT a warm welcome email. It's a test: "are you serious enough for this community?"

      ## TEST CASE
      #{test_case['description']&.strip}

      ## APPLICANT
      Name: #{applicant['name']}
      #{essays.presence || "(no essays)"}

      ## GENERATED EMAIL
      Subject: #{subject}
      Word count: #{word_count}

      ---
      #{body}
      ---

      ## EVALUATION CRITERIA (rate 0.0 to 1.0 each):

      **1. personalization_depth** (0.0-1.0):
      Does the email reference something SPECIFIC from the applicant's essays?
      - 1.0: Precise reference to a specific detail ("your 14-month ADU permit", "the school board meeting where you left in tears")
      - 0.5: References a topic but vaguely ("your interest in housing", "education issues")
      - 0.0: Generic, could be sent to anyone
      - Note: only ONE reference expected in this short format. Quality over quantity.

      **2. voice_fidelity** (0.0-1.0):
      Does this sound like a busy founder typing on their phone?
      - 1.0: Short, punchy, slightly challenging. Could be a real person's email. No fluff.
      - 0.5: Mostly natural but too polished, too warm, or too structured
      - 0.0: Sounds like an AI assistant, corporate newsletter, or PR email

      **3. question_quality** (0.0-1.0):
      Is the question direct, challenging, and specific?
      - 1.0: Pointed question that demands a real answer ("Have you been to any school board meetings since?" "What happened with the permit — did they ever fix it?")
      - 0.5: Somewhat relevant but soft or generic ("What issues matter most to you?")
      - 0.0: Generic or no question at all

      **4. brevity** (0.0-1.0):
      Is the email the right length? (Target: 40-55 words)
      - 1.0: 40-55 words, reads like a text message from a busy person
      - 0.8: 55-70 words, still short and personal — score it well
      - 0.5: 70-90 words, getting too long for this format
      - 0.0: Over 100 words or under 20 words
      IMPORTANT: 55-70 words is still a GOOD score (0.7-0.8). The email should feel extremely short.

      **5. no_ai_tells** (0.0-1.0):
      Are there AI writing patterns?
      - 1.0: Zero AI tells. No em dashes, no "here's the kicker", no "delve", no "Dear", no sign-off block (-Garry / Founder, garryslist.org)
      - 0.5: 1-2 minor tells
      - 0.0: Multiple obvious AI patterns

      Respond with ONLY a JSON object:
      {"personalization_depth": X, "voice_fidelity": X, "question_quality": X, "brevity": X, "no_ai_tells": X}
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
    Rails.logger.error("WelcomeEmailJudge API error: #{e.message}")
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
