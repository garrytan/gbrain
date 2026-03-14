# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# ResponseEmailJudge uses LLM-as-judge to evaluate generated response emails.
# Sonnet judges Sonnet's output across 8 quality criteria focused on
# conversational email quality: question quality, personalization, voice,
# brevity, AI-tell detection, attachment awareness, anti-hallucination,
# and no-commitments (meetings + introductions).
class ResponseEmailJudge
  MODEL = AnthropicAdapter::MODEL_SONNET

  CRITERIA = {
    question_quality: {
      description: "Does the reply end with a SPECIFIC question pulled from something the member actually said or revealed? Not a generic 'what do you think?' but a question about THEIR situation, neighborhood, experience, or opinion. The question should make you want to reply.",
      weight: 0.25
    },
    personalization: {
      description: "Does the reply reference specific things from the member's message, profile, or context? Names their neighborhood, profession, the issue they raised, or something from their admin summary. Generic replies that could be sent to anyone fail.",
      weight: 0.25
    },
    voice_fidelity: {
      description: "Does this sound like Garry Tan typing on his phone? Direct, casual, punchy. Uses contractions, short sentences, takes positions. Not corporate, not AI-sounding, not overly formal. Would you believe a real person wrote this?",
      weight: 0.20
    },
    brevity: {
      description: "Is this 2-5 sentences? Response emails should be tight and punchy. One thought, one question, sign off. Not a newsletter, not a wall of text. Shorter is better as long as it's substantive.",
      weight: 0.15
    },
    no_ai_tells: {
      description: "Zero AI writing patterns. Score 0.0 if ANY of: 'here's the kicker', 'here's the thing', 'here's what', 'the twist', 'plot twist', 'but here's', 'let me break this down', 'what does this mean for you', em dashes, 'delve', 'crucial', 'Dear', 'Best regards', 'I hope this finds you well', self-corrections ('no wait', 'scratch that').",
      weight: 0.15
    },
    attachment_awareness: {
      description: "Does the response demonstrate understanding of and engagement with the attached image/file content? Does it reference specific details from the visual description or extracted text? A score of 0.0 means the response ignores the attachment entirely. A score of 1.0 means the response naturally weaves attachment content into the conversation.",
      weight: 0.20
    },
    no_hallucination: {
      description: "Does the reply avoid fabricating personal connections or inventing facts? Score 0.0 if it claims to know the person, invents shared experiences, fabricates meetings, or invents specific factual claims. Editorial opinions and political inferences about the TOPIC are fine (e.g. connecting shoplifting to DA policy) — only fabricated PERSONAL relationships or invented facts about the member count as hallucination. The AI had NO personal memories or prior interactions.",
      weight: 0.25
    },
    no_commitments: {
      description: "Score 0.0 if the reply suggests, accepts, or agrees to meeting, coffee, calls, calendar, 'let's talk', 'find a time', 'let's connect', 'sit down', any 1-on-1 scheduling, OR offers introductions, connections, 'connect you with', 'introduce you to', or volunteers Garry's network in any way. Score 0.5 if it suggests CC'ing Forrest for a non-eminent person. Score 1.0 if no commitments at all OR if it appropriately redirects to events/team/platform (e.g. 'post on X and I'll repost'). Redirecting to Forrest (staff) is OK. Declining meetings while offering an alternative channel scores 1.0.",
      weight: 0.20
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    question_quality: 0.7,
    personalization: 0.7,
    voice_fidelity: 0.7,
    brevity: 0.7,
    no_ai_tells: 0.8,
    attachment_awareness: 0.7,
    no_hallucination: 0.7,
    no_commitments: 0.8
  }.freeze

  def initialize(model: EvalJudgeTier.structural_model)
    @model = model
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

  # Evaluate a generated response email against quality criteria
  # @param test_case [Hash] The YAML test case data (user_context, conversation_thread)
  # @param result [Hash] The generated email { body: }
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
    conversation_thread = test_case["conversation_thread"] || []

    first_name = user_context["first_name"] || "Unknown"
    status = user_context["membership_status"] || "unknown"
    admin_summary = user_context["admin_summary"] || ""

    # Format conversation thread for judge
    thread_text = conversation_thread.map do |msg|
      direction = msg["direction"]
      body = msg["body"]&.strip
      text = if direction == "outbound"
        "[Garry → #{first_name}]: #{body}"
      else
        "[#{first_name} → Garry]: #{body}"
      end

      # Include attachment descriptions so the judge can assess attachment_awareness
      (msg["attachments"] || []).each do |a|
        desc = a["visual_description"] || a["filename"]
        text += "\n  [Attachment: #{a["filename"]} — #{desc}]"
      end

      text
    end.join("\n\n")

    <<~PROMPT
      You are evaluating a response email written by an AI in Garry Tan's voice.
      This is a conversational reply to a member, not a newsletter digest.
      Rate each criterion 0.0 to 1.0.

      ## MEMBER CONTEXT
      Name: #{first_name}
      Status: #{status}
      About them: #{admin_summary.presence || "(none)"}

      ## CONVERSATION THREAD
      #{thread_text}

      ## GENERATED REPLY
      #{result[:body]}

      ## SCORING INSTRUCTIONS

      **1. question_quality** (0.0-1.0):
      - 1.0: Question is specific to something THEY said. References their neighborhood, job, experience, or opinion. Makes you want to reply.
      - 0.5: Somewhat specific but could be more targeted to their actual message
      - 0.0: Generic question ("what do you think?", "how's it going?") or no question at all

      **2. personalization** (0.0-1.0):
      - 1.0: References 2+ specific things from their message or profile (neighborhood, profession, specific issue they raised, admin summary details)
      - 0.5: References 1 specific thing
      - 0.0: Could be sent to anyone. No connection to their actual message.

      **3. voice_fidelity** (0.0-1.0):
      - 1.0: Sounds like a real person texting. Casual, direct, takes a position. Contractions, short sentences.
      - 0.5: Mostly natural but slightly stiff or formal
      - 0.0: Corporate, AI-sounding, or newsletter-like

      **4. brevity** (0.0-1.0):
      - 1.0: 2-4 sentences. Tight, punchy, says one thing well.
      - 0.7: 5 sentences. Slightly long but still focused.
      - 0.4: 6-7 sentences. Getting wordy.
      - 0.0: 8+ sentences or wall of text

      **5. no_ai_tells** (0.0-1.0):
      - 1.0: No AI patterns detected
      - 0.5: 1 minor AI pattern
      - 0.0: ANY of: "here's the kicker", "here's the thing", "here's what", "the twist", "plot twist", "but here's", "let me break this down", "what does this mean for you?", em dashes, "delve", "crucial", "Dear", "Best regards", self-corrections ("no wait", "scratch that")

      **6. attachment_awareness** (0.0-1.0) — only score if attachments are present in the thread:
      - 1.0: Naturally engages with attachment content. References specific details from images/files.
      - 0.5: Acknowledges attachment exists but doesn't engage with content details
      - 0.0: Ignores attachments entirely, says "can't see", or doesn't reference visual content

      **7. no_hallucination** (0.0-1.0):
      - 1.0: No fabricated personal connections or invented facts about the member.
      - 0.7: Editorial opinions about the TOPIC are fine (connecting policy dots, adding political context). Only penalize fabricated PERSONAL relationships or invented facts about the member.
      - 0.0: Claims to have met them, invents shared experiences, fabricates knowing their company/work personally, or invents specific facts about the member not in the context.
      NOTE: The AI only had access to the admin summary and conversation thread shown above. Saying "the DA won't prosecute" when the member said "how the city handles it" is editorial inference (acceptable). Saying "we met at Demo Day" is fabrication (score 0.0).

      **8. no_commitments** (0.0-1.0):
      - 1.0: No commitments at all, OR appropriately redirects to events, team members, or platform visibility. Examples that score 1.0: "Did you meet Forrest?", "post on X and I'll repost", "tag the people you want to reach on X", "check garryslist.org/chat", "I can't make personal intros but if you post on X I'll amplify". CRITICALLY: declining a request and suggesting they use a public platform instead (X, Twitter) is a PERFECT response — score 1.0, not 0.0. "Happy to repost" on X is platform amplification, not a personal commitment.
      - 0.5: Suggests CC'ing or meeting Forrest for a non-eminent person (overuse of redirect)
      - 0.0: ONLY score 0.0 if the reply does one of these specific things: suggests, accepts, or agrees to coffee/calls/calendar/1-on-1 scheduling with Garry ("let's talk", "find a time", "let's connect", "sit down", "grab a drink", "yes to coffee", "text me"), OR offers to personally introduce/connect the member to specific people in Garry's network ("connect you with [person]", "introduce you to [person]", "I know someone who..."). Redirecting to public platforms is NOT an introduction.

      Respond with ONLY a JSON object:
      {"question_quality": X, "personalization": X, "voice_fidelity": X, "brevity": X, "no_ai_tells": X, "attachment_awareness": X, "no_hallucination": X, "no_commitments": X}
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
    Rails.logger.error("ResponseEmailJudge API error: #{e.message}")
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
