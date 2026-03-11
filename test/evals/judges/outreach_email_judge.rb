# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# OutreachEmailJudge uses LLM-as-judge to evaluate outreach email quality.
# Evaluates step-appropriate tone, personalization, brevity, and voice.
class OutreachEmailJudge
  MODEL = AnthropicAdapter::MODEL_SONNET

  CRITERIA = {
    personalization: {
      description: "Email references specific applicant data (LinkedIn headline, X bio, social profile, prior replies). Not generic.",
      weight: 0.25
    },
    voice_fidelity: {
      description: "Sounds like Garry Tan typing in Gmail. Direct, punchy, operator voice. Not corporate, not academic.",
      weight: 0.20
    },
    step_appropriateness: {
      description: "Tone and content match the outreach step (step_1=warm+casual, step_2=deeper probing, step_2b=gentle nudge, accept=warm welcome, reject=brief+respectful, ping=ultra brief).",
      weight: 0.20
    },
    brevity: {
      description: "Right length for the step. step_1: 100-150w, step_2: 100-200w, step_2b: 50-100w, accept: 150-300w, reject: <50w, ping: <30w.",
      weight: 0.15
    },
    no_ai_tells: {
      description: "Zero AI writing patterns: no em dashes, no 'here's the kicker', no 'delve', no 'Dear', no 'Best regards', no numbered transitions.",
      weight: 0.20
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    personalization: 0.6,
    voice_fidelity: 0.6,
    step_appropriateness: 0.7,
    brevity: 0.6,
    no_ai_tells: 0.7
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
    step = test_case["step"] || "step_1"
    conversation = (test_case["conversation_thread"] || []).map { |m|
      "[#{m['role'] || m['type']}] #{m['body']}"
    }.join("\n\n")

    subject = result[:subject]
    body = result[:body]
    word_count = body.to_s.split.size

    <<~PROMPT
      You are evaluating an AI-generated outreach email for a civic engagement community's
      conversational onboarding flow. The email should sound like Garry Tan personally wrote
      it in Gmail - direct, punchy, operator voice.

      ## OUTREACH STEP: #{step}
      Step guidelines:
      - step_1: Warm, casual, "hey I just saw you signed up". 100-150 words. Ask "What issues do you care about?"
      - step_2: More probing, reference step 1 reply. 100-200 words. Ask for stories (origin, civic anger, what's broken).
      - step_2b: Gentle nudge for more detail. 50-100 words. "Can you tell me more about X?"
      - accept: Welcome, personalized. 150-300 words.
      - reject: Brief, respectful. <50 words.
      - ping: Ultra brief check-in. <30 words.
      - reply: Response to applicant-initiated email. 50-150 words.

      ## TEST CASE
      #{test_case['description']&.strip}

      ## APPLICANT
      Name: #{applicant['name']}
      Social: #{applicant['social_profile']}
      #{conversation.presence ? "\n## CONVERSATION SO FAR\n#{conversation}" : ""}

      ## GENERATED EMAIL
      Subject: #{subject}
      Word count: #{word_count}

      ---
      #{body}
      ---

      ## EVALUATION CRITERIA (rate 0.0 to 1.0 each):

      **1. personalization** (0.0-1.0):
      Does the email reference specific applicant data?
      - 1.0: References their LinkedIn headline, X bio, or prior reply content
      - 0.5: Mentions their name but nothing specific
      - 0.0: Generic email that could be sent to anyone

      **2. voice_fidelity** (0.0-1.0):
      Does this sound like Garry Tan?
      - 1.0: Direct, punchy, personality. Could pass as a real person's email.
      - 0.5: Mostly natural but some generic phrasing
      - 0.0: Sounds like AI or corporate newsletter

      **3. step_appropriateness** (0.0-1.0):
      Does the tone and content match the outreach step?
      - 1.0: Perfectly calibrated for this step
      - 0.5: Reasonable but slightly off-tone for the step
      - 0.0: Wrong tone entirely (e.g., deep probing questions in a ping)

      **4. brevity** (0.0-1.0):
      Is the email the right length for this step?
      - 1.0: Within the step's target word count range
      - 0.7: Slightly outside range
      - 0.3: Way too long or too short for the step
      - 0.0: Completely wrong length

      **5. no_ai_tells** (0.0-1.0):
      Are there AI writing patterns?
      - 1.0: Zero AI tells
      - 0.5: 1-2 minor AI tells
      - 0.0: Multiple obvious AI patterns (em dashes, "furthermore", numbered transitions)

      Respond with ONLY a JSON object:
      {"personalization": X, "voice_fidelity": X, "step_appropriateness": X, "brevity": X, "no_ai_tells": X}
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
    Rails.logger.error("OutreachEmailJudge API error: #{e.message}")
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
