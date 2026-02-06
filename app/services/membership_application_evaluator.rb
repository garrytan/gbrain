class MembershipApplicationEvaluator
  STEP_PROMPTS = {
    "civic_issues" => <<~P,
      The applicant is joining Garry's List, a civic engagement community in the Bay Area.
      They were asked "What civic issues matter most to you?"
      They selected these topics: %{selections}
      They wrote: "%{content}"

      Has the applicant explained enough about their civic concerns to give us a sense of who they are?
      A few sentences showing genuine thought is plenty. But we need more than just restating the checkbox labels.
      Err on the side of accepting — if they've said anything specific or personal, that's enough.
    P
    "civic_engagement" => <<~P,
      The applicant was asked "How have you been civically engaged?"
      They selected: %{selections}
      They wrote: "%{content}"

      Has the applicant given us a real sense of how they've participated in civic life?
      A specific example or two is great. Generic statements like "I vote" without any detail aren't enough.
      Err on the side of accepting — brief but specific is fine.
    P
    "why_join" => <<~P
      The applicant was asked "Why do you want to join Garry's List?"
      They wrote: "%{content}"

      Does their response show genuine motivation to be part of a civic community?
      We're looking for something personal — not "it seems cool" but why THIS community matters to THEM.
      Err on the side of accepting — even a couple of honest sentences is enough.
    P
  }.freeze

  # Per-step inline evaluation (called via AJAX as they type)
  def self.evaluate_step(step_name, content, selections = nil)
    return { pass: false, question: nil } if content.to_s.strip.length < 15

    template = STEP_PROMPTS[step_name]
    return { pass: true } unless template

    prompt_text = template % { content: content, selections: selections || "none" }

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    response = llm.chat(
      messages: [{ role: :user, content: prompt_text }],
      tools: [step_tool],
      tool_choice: { type: "tool", name: "evaluate_step" },
      max_tokens: 200
    )

    tool_use = response[:tool_use]&.first
    return { pass: true } unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys

    { pass: input[:pass], question: input[:question] }
  rescue => e
    Rails.logger.error("[MembershipApplicationEvaluator] Step error: #{e.message}")
    { pass: true } # fail open
  end

  # Full-form evaluation (called on submit as safety net)
  def initialize(params)
    @civic_issues = params["civic_issues"]
    @civic_engagement = params["civic_engagement"]
    @why_join = params["why_join"]
  end

  def evaluate
    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))

    response = llm.chat(
      messages: [{ role: :user, content: full_prompt }],
      tools: [full_evaluation_tool],
      tool_choice: { type: "tool", name: "evaluate_application" },
      max_tokens: 300
    )

    tool_use = response[:tool_use]&.first
    return { pass: true } unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys

    { pass: input[:pass], feedback: input[:feedback] }
  rescue => e
    Rails.logger.error("[MembershipApplicationEvaluator] Error: #{e.message}")
    { pass: true }
  end

  private

  def self.step_tool
    {
      name: "evaluate_step",
      description: "Evaluate if the applicant's response has enough substance",
      input_schema: {
        type: "object",
        properties: {
          pass: { type: "boolean", description: "true if the response has enough substance" },
          question: { type: "string", description: "If not passing, a single friendly follow-up question to help them elaborate. If passing, empty string." }
        },
        required: %w[pass question]
      }
    }
  end

  def full_prompt
    <<~PROMPT
      You are reviewing a membership application for Garry's List, a civic engagement community for the Bay Area and California.

      Evaluate whether the applicant has put in genuine effort. We're not looking for essays — just enough to show they're a real person who cares about civic issues. A few thoughtful sentences is fine.

      REJECT if:
      - Responses are clearly placeholder/test text (e.g., "test", "asdf", "xxx")
      - Responses are so vague they say nothing (e.g., "I care about stuff")
      - The "why join" section is filler that doesn't reflect any real thought

      ACCEPT if:
      - They mention specific issues, even briefly
      - They show any genuine interest in civic engagement
      - Their "why join" reflects real motivation, even if short

      Err on the side of accepting. Most real applicants should pass.

      ---

      CIVIC ISSUES:
      #{@civic_issues}

      CIVIC ENGAGEMENT:
      #{@civic_engagement}

      WHY I WANT TO JOIN:
      #{@why_join}
    PROMPT
  end

  def full_evaluation_tool
    {
      name: "evaluate_application",
      description: "Evaluate if the membership application shows genuine effort",
      input_schema: {
        type: "object",
        properties: {
          pass: { type: "boolean", description: "true if the application shows genuine effort" },
          feedback: { type: "string", description: "If rejecting, a friendly 1-2 sentence suggestion for what to improve. If accepting, leave empty." }
        },
        required: %w[pass feedback]
      }
    }
  end
end
