# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# WelcomeEmailJudge uses LLM-as-judge to evaluate welcome email quality.
# Evaluates personalization, voice authenticity, question quality, brevity, and AI tells.
class WelcomeEmailJudge
  CRITERIA = {
    personalization_depth: {
      description: "Email references something specific from the applicant's essays. A precise reference ('your 14-month ADU permit') scores high. A vague one ('your interest in housing') scores low.",
      weight: 0.25
    },
    voice_fidelity: {
      description: "Sounds like a real person typing in Gmail. Warm but direct, not corporate or AI assistant. Casual, personal, genuine. Has a sign-off (-g) and feels like a real email.",
      weight: 0.30
    },
    welcome_warmth: {
      description: "This is a WELCOME email — the person is already approved. Should feel genuinely warm and welcoming ('you're in!'), mention what they get (chatbot, weekly email, community), and include sign-off with PS preferences link.",
      weight: 0.25
    },
    no_ai_tells: {
      description: "Zero banned AI writing patterns: no em dashes, no 'here's the kicker', no 'delve', no 'Dear', no 'Best regards', no numbered transitions.",
      weight: 0.20
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    personalization_depth: 0.5,
    voice_fidelity: 0.5,
    welcome_warmth: 0.5,
    no_ai_tells: 0.6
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
      The email should sound like Garry Tan personally welcoming a new member he just approved.
      It should be 50-80 words, reference something specific from their application, briefly
      mention what they get, and end with just -g. No PS line, no Founder line, no lists.
      Think: busy person typing on their phone.

      This IS a warm welcome email. The person is already approved and in.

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
      - 1.0: Precise reference to a specific detail ("your 14-month ADU permit", "the school board meeting")
      - 0.5: References a topic but vaguely ("your interest in housing")
      - 0.0: Generic, could be sent to anyone

      **2. voice_fidelity** (0.0-1.0):
      Does this sound like a real person typing in Gmail?
      - 1.0: Warm, direct, casual. Could be a real person's email. Has personality.
      - 0.5: Mostly natural but too polished or too structured
      - 0.0: Sounds like an AI assistant, corporate newsletter, or form letter

      **3. welcome_warmth** (0.0-1.0):
      Does this feel like a genuine welcome?
      - 1.0: "You're in!" energy. Mentions what they get in passing (not a list). Has -g sign-off. Short and warm.
      - 0.5: Welcomes them but too long, too listy, or has unnecessary PS/Founder lines
      - 0.0: Doesn't feel like a welcome, too combative, or missing key elements

      **4. no_ai_tells** (0.0-1.0):
      Are there AI writing patterns?
      - 1.0: Zero AI tells. No em dashes, no "here's the kicker", no "delve", no "Dear", no "Best regards"
      - 0.5: 1-2 minor tells
      - 0.0: Multiple obvious AI patterns
      Note: -g sign-off is EXPECTED, not an AI tell.

      Respond with ONLY a JSON object:
      {"personalization_depth": X, "voice_fidelity": X, "welcome_warmth": X, "no_ai_tells": X}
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
