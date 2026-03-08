# frozen_string_literal: true

# EventEmailJudge uses LLM-as-judge to evaluate generated event emails
# Sonnet judges Haiku's output across 7 quality criteria
class EventEmailJudge
  MODEL = AnthropicAdapter::MODEL_SONNET

  CRITERIA = {
    gmail_authenticity: {
      description: "Does this read like a real person typed it in Gmail? No newsletter formatting, no corporate greetings, no 'I hope this finds you well'. Shorter = more authentic.",
      weight: 0.20
    },
    personalization_depth: {
      description: "Does the email reference something SPECIFIC about this user in a natural, non-awkward way? References to essays, memories, positions, location, or profession count.",
      weight: 0.25
    },
    voice_fidelity: {
      description: "Does this sound like Garry Tan? Direct, punchy, no hedging, no filler, operator energy. Uses casual language, contractions, short sentences.",
      weight: 0.15
    },
    event_clarity: {
      description: "Does the email clearly convey the event name, date, and purpose? For invites: is there a clear call to action? For YSM: are the meeting group members introduced naturally?",
      weight: 0.15
    },
    tone_appropriateness: {
      description: "Is the tone right for the email type? Invites: confident and welcoming. Follow-ups: casual and not needy. YSM: enthusiastic about the connections.",
      weight: 0.10
    },
    subject_line_punch: {
      description: "Is the subject line specific, punchy, and mentions the event? Does it feel like a real email subject, not a newsletter title?",
      weight: 0.05
    },
    no_ai_tells: {
      description: "Zero AI writing patterns. Score 0.0 if ANY of: 'here's the kicker', 'here's the thing', 'the twist?', 'plot twist', 'but here's', 'let me break this down', em dashes, 'delve', 'crucial', 'I hope this email finds you well', 'Dear', 'Best regards'.",
      weight: 0.10
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    gmail_authenticity: 0.6,
    personalization_depth: 0.6,
    voice_fidelity: 0.7,
    event_clarity: 0.6,
    tone_appropriateness: 0.6,
    subject_line_punch: 0.5,
    no_ai_tells: 0.6
  }.freeze

  def initialize(model: MODEL)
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
    user_context = test_case["user_context"] || {}
    email_type = test_case["email_type"] || "initial_invite"

    first_name = user_context["first_name"] || "Unknown"
    status = user_context["membership_status_context"] || user_context["membership_status"] || "unknown"

    positions = (user_context["issue_positions"] || []).map { |p| "#{p['issue']}: #{p['stance']}" }.join(", ")
    admired = (user_context["admired_politicians"] || []).map { |p| p["name"] }.join(", ")
    memories = (user_context["memories"] || []).first(5).join("\n")
    essays = (user_context["essays"] || {}).map { |k, v| "#{k}: #{v}" }.join("\n")

    event_name = user_context["event_name"] || "Unknown Event"
    event_date = user_context["event_date"] || ""
    event_location = user_context["event_location"] || ""

    meeting_members = ""
    if email_type == "you_should_meet" && user_context["meeting_group_members"]
      meeting_members = user_context["meeting_group_members"].map { |m| "- #{m['name']}: #{m['bio']}" }.join("\n")
    end

    <<~PROMPT
      You are evaluating a personalized event email written by an AI in Garry Tan's voice.
      Rate each criterion 0.0 to 1.0.

      ## EMAIL TYPE: #{email_type.titleize}

      ## USER CONTEXT
      Name: #{first_name}
      Status: #{status}
      Issue positions: #{positions.presence || "(none)"}
      Admired politicians: #{admired.presence || "(none)"}

      Memories from chat:
      #{memories.presence || "(none)"}

      Application essays:
      #{essays.presence || "(none)"}

      ## EVENT
      Name: #{event_name}
      Date: #{event_date}
      Location: #{event_location}
      #{meeting_members.present? ? "\n## MEETING GROUP MEMBERS\n#{meeting_members}" : ""}

      ## GENERATED EMAIL
      Subject: #{result[:subject]}

      #{result[:body]}

      ## SCORING INSTRUCTIONS

      **1. gmail_authenticity** (0.0-1.0):
      - 1.0: Reads like a real email from a friend. You'd believe a human typed this.
      - 0.5: Mostly natural but has some newsletter-ish formatting
      - 0.0: Obviously AI-generated. Corporate greeting, formatted sections.

      **2. personalization_depth** (0.0-1.0):
      - 1.0: References 2+ specific things from user data (essays, memories, positions)
      - 0.7: References 1 specific thing from user data
      - 0.4: Generic references that could apply to anyone
      - 0.0: No personalization at all.

      **3. voice_fidelity** (0.0-1.0):
      - 1.0: Punchy, direct, takes positions. Sounds like Garry Tan.
      - 0.5: Neutral but not corporate.
      - 0.0: Corporate PR or obviously AI-generated tone.

      **4. event_clarity** (0.0-1.0):
      - 1.0: Event details clear, call to action natural.
      - 0.5: Event mentioned but details fuzzy
      - 0.0: Unclear what event this is about

      **5. tone_appropriateness** (0.0-1.0):
      - For invites: confident, welcoming, not desperate
      - For follow-ups: casual, not needy or guilt-tripping
      - For YSM: enthusiastic about the connections, introduces members naturally

      **6. subject_line_punch** (0.0-1.0):
      - 1.0: Specific, mentions event. You'd open this.
      - 0.0: "Newsletter" or generic style

      **7. no_ai_tells** (0.0-1.0):
      - 1.0: No AI patterns detected
      - 0.0: ANY of: "here's the kicker", "here's the thing", em dashes, "delve", "crucial", corporate greetings

      Respond with ONLY a JSON object:
      {"gmail_authenticity": X, "personalization_depth": X, "voice_fidelity": X, "event_clarity": X, "tone_appropriateness": X, "subject_line_punch": X, "no_ai_tells": X}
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
    Rails.logger.error("EventEmailJudge API error: #{e.message}")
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
