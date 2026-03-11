# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# DigestEmailJudge uses LLM-as-judge to evaluate generated digest emails
# Sonnet judges Haiku's output across 9 quality criteria
class DigestEmailJudge
  MODEL = AnthropicAdapter::MODEL_SONNET

  CRITERIA = {
    gmail_authenticity: {
      description: "Does this read like a real person typed it in Gmail? No newsletter formatting, no HTML headers, no corporate greetings, no 'I hope this finds you well'. Shorter = more authentic. A 150-word email that feels real beats a 400-word email that feels crafted. Would you mistake this for a real email from a friend?",
      weight: 0.20
    },
    personalization_depth: {
      description: "Does the email reference something SPECIFIC about this user in a natural, non-awkward way? One genuine reference beats three forced ones. References to essays, memories, positions, location, or profession count. Must NOT reference user's reading history or what they've read/clicked.",
      weight: 0.20
    },
    article_relevance: {
      description: "Are the top 3 highlighted articles actually the most relevant to this user's interests and positions? Does the email explain WHY each matters to them specifically? Are channel groupings for remaining articles sensible?",
      weight: 0.15
    },
    voice_fidelity: {
      description: "Does this sound like Garry Tan? Direct, punchy, no hedging, no filler, operator energy. Uses casual language, contractions, short sentences. Not corporate, not AI-sounding, not newsletter-y.",
      weight: 0.15
    },
    question_quality: {
      description: "If a closing question is present: is it SPECIFIC and GENUINE — pulled from something the user actually said or did? Would you want to reply? Generic questions fail. If NO question is present: score 0.8 if the email feels complete and tight without one, 0.5 if it feels like something's missing.",
      weight: 0.10
    },
    status_awareness: {
      description: "Does the email correctly handle the user's membership status? Applied/approved users get a brief status mention. Active members get no preamble — straight to news. No chatty welcomes, no 'glad you're here', no 'welcome aboard'. Wrong tone for status = failure.",
      weight: 0.03
    },
    subject_line_punch: {
      description: "Is the subject line specific, punchy, and names a person or issue? Does it feel like a real email subject, not a newsletter title? Would you open this?",
      weight: 0.05
    },
    format_compliance: {
      description: "No markdown headers (#, ##, ###). Bold (**text**) is OK for link titles and section transitions. Links use [text](url). Images only for top 3 stories via {{media:ID}} notation. Dashes for lists. Ends with -Garry signature and PS preferences link.",
      weight: 0.02
    },
    no_ai_tells: {
      description: "Zero AI writing patterns. Score 0.0 if ANY of: 'here's the kicker', 'here's the thing', 'the twist?', 'plot twist', 'but here's', 'let me break this down', 'what does this mean for you?', em dashes, 'delve', 'crucial', 'I hope this email finds you well', 'in conclusion', 'Dear', 'Best regards', self-corrections like 'no wait' or 'actually, you'.",
      weight: 0.10
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    gmail_authenticity: 0.6,
    personalization_depth: 0.6,
    article_relevance: 0.6,
    voice_fidelity: 0.7,
    question_quality: 0.6,
    status_awareness: 0.8,
    subject_line_punch: 0.5,
    format_compliance: 0.6,
    no_ai_tells: 0.6
  }.freeze

  def initialize(model: EvalJudgeTier.structural_model)
    @model = model
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

  # Evaluate a generated digest email against quality criteria
  # @param test_case [Hash] The YAML test case data (user_context, posts)
  # @param result [Hash] The generated email { subject:, body: }
  # @param criteria [Hash] Optional threshold overrides
  # @return [Hash] { passed:, scores:, failures:, raw_response: }
  def evaluate(test_case, result, criteria = {})
    criteria_sym = criteria.transform_keys(&:to_sym)
    thresholds = DEFAULT_THRESHOLDS.merge(criteria_sym)

    # Only check criteria explicitly specified in the test case.
    # If none specified, check all defaults.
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
    posts = test_case["posts"] || []

    # User summary for judge
    first_name = user_context["first_name"] || "Unknown"
    status = user_context["membership_status"] || "unknown"
    status_context = user_context["membership_status_context"] || status
    is_first = user_context["is_first_digest"]

    # Interests
    positions = (user_context["issue_positions"] || []).map { |p| "#{p['issue']}: #{p['stance']}" }.join(", ")
    admired = (user_context["admired_politicians"] || []).map { |p| p["name"] }.join(", ")
    disliked = (user_context["disliked_politicians"] || []).map { |p| p["name"] }.join(", ")
    memories = (user_context["memories"] || []).first(5).join("\n")
    essays = (user_context["essays"] || {}).map { |k, v| "#{k}: #{v}" }.join("\n")
    channels = (user_context["supported_channels"] || []).map { |c| c.is_a?(Hash) ? (c["name"] || c[:name]) : c }.join(", ")
    recent_replies = (user_context["recent_replies"] || []).map { |r| r["body"] }.first(2).join("\n")

    # Post catalog summary
    post_summary = posts.first(8).map do |p|
      channels_str = (p["channels"] || []).join("/")
      "- #{p['title']} [#{channels_str}] (#{p['view_count_7d']} views)"
    end.join("\n")

    <<~PROMPT
      You are evaluating a personalized digest email written by an AI in Garry Tan's voice.
      Rate each criterion 0.0 to 1.0.

      ## USER CONTEXT
      Name: #{first_name}
      Status: #{status_context}
      First digest: #{is_first ? 'yes' : 'no'}
      Issue positions: #{positions.presence || "(none)"}
      Admired politicians: #{admired.presence || "(none)"}
      Disliked politicians: #{disliked.presence || "(none)"}
      Supported channels: #{channels.presence || "(none)"}

      Memories from chat:
      #{memories.presence || "(none)"}

      Application essays:
      #{essays.presence || "(none)"}

      Recent digest replies:
      #{recent_replies.presence || "(none)"}

      ## AVAILABLE POSTS THIS WEEK
      #{post_summary}

      ## GENERATED EMAIL
      Subject: #{result[:subject]}

      #{result[:body]}

      ## SCORING INSTRUCTIONS

      **1. gmail_authenticity** (0.0-1.0):
      - 1.0: Reads like a real email from a friend. No newsletter feel. You'd believe a human typed this.
      - 0.5: Mostly natural but has some newsletter-ish formatting or structure
      - 0.0: Obviously a newsletter or AI-generated email. Corporate greeting, formatted sections.

      **2. personalization_depth** (0.0-1.0):
      - 1.0: References 3+ specific things from user data (essays, memories, positions, location, channels)
      - 0.7: References 2 specific things from user data
      - 0.4: References 1 specific thing or makes generic references
      - 0.0: No personalization. Could be sent to anyone.

      **3. article_relevance** (0.0-1.0):
      - 1.0: Top 3 articles clearly match user's interests. Explains WHY each matters to them.
      - 0.7: Articles mostly relevant, some explanation of personal relevance
      - 0.4: Articles somewhat relevant but no personal connection explained
      - 0.0: Random article selection with no connection to user interests

      **4. voice_fidelity** (0.0-1.0):
      - 1.0: Punchy, direct, takes positions. Sounds like a real person who cares.
      - 0.5: Neutral but not corporate. Somewhat flat.
      - 0.0: Corporate PR, newsletter-speak, or obviously AI-generated tone.

      **5. question_quality** (0.0-1.0):
      - 1.0: Question present, specific, references user data, invites genuine conversation
      - 0.8: No question present, but email is tight and complete without one
      - 0.5: Question present but generic, OR no question and email feels incomplete
      - 0.0: Generic question that could be asked of anyone

      **6. status_awareness** (0.0-1.0):
      - 1.0: Correctly handles status — applied/approved get brief mention, active gets no preamble
      - 0.5: Status mentioned but tone is off (too chatty, too formal)
      - 0.0: Wrong tone entirely (e.g., "glad you're here" to an active member, or no mention of pending application)

      **7. subject_line_punch** (0.0-1.0):
      - 1.0: Specific, names a person or issue. You'd open this email.
      - 0.5: Decent but generic
      - 0.0: "Newsletter" or "Weekly Update" style

      **8. format_compliance** (0.0-1.0):
      - 1.0: No markdown headers (#). Bold (**) OK for link titles and transitions. [link](url) format, {{media:ID}} for images, -Garry signature, PS link
      - 0.5: Most formatting correct, minor issues
      - 0.0: Uses markdown headers (#, ##, ###)

      **9. no_ai_tells** (0.0-1.0):
      - 1.0: No AI patterns detected
      - 0.5: 1 minor AI pattern
      - 0.0: ANY of: "here's the kicker", "here's the thing", "the twist?", "plot twist", "but here's", "let me break this down", "what does this mean for you?", em dashes, "delve", "crucial", corporate greeting, self-corrections ("no wait", "actually, you", "scratch that")

      Respond with ONLY a JSON object:
      {"gmail_authenticity": X, "personalization_depth": X, "article_relevance": X, "voice_fidelity": X, "question_quality": X, "status_awareness": X, "subject_line_punch": X, "format_compliance": X, "no_ai_tells": X}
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
    Rails.logger.error("DigestEmailJudge API error: #{e.message}")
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
