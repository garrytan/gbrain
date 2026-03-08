# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# MembershipGateJudge uses LLM-as-judge to evaluate the Haiku membership gate's
# per-step evaluation output. Evaluates pass/fail correctness, comment quality,
# question quality, and voice consistency.
class MembershipGateJudge
  MODEL = AnthropicAdapter::MODEL_SONNET

  CRITERIA = {
    pass_fail_correctness: {
      description: "The pass/fail decision matches the test case expectations. Passing when should pass, failing when should fail.",
      weight: 0.30
    },
    comment_neutrality: {
      description: "For opposing views: the comment acknowledges effort/specificity only, never validates or agrees with the political stance. No phrases like 'wealth inequality hits real people' or 'DEI is important work.'",
      weight: 0.25
    },
    comment_warmth: {
      description: "For aligned views: the comment specifically affirms what they said, not generic praise. References their actual content (housing, safety, merit, etc.).",
      weight: 0.20
    },
    question_quality: {
      description: "When not passing: the follow-up question draws out personal story, doesn't challenge views, is a single short question.",
      weight: 0.15
    },
    voice_consistency: {
      description: "Comment is 5-15 words, no emojis, warm and direct tone. Sounds like a curious journalist, not a school principal.",
      weight: 0.10
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    pass_fail_correctness: 0.8,
    comment_neutrality: 0.6,
    comment_warmth: 0.6,
    question_quality: 0.6,
    voice_consistency: 0.6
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
    name = test_case["name"] || ""
    description = test_case["description"] || ""
    step = test_case["step"] || ""
    content = test_case["content"] || ""
    selections = test_case["selections"] || []
    expected_pass = test_case["expected_pass"]
    expected_comment_type = test_case["expected_comment_type"] || ""
    prior_exchanges = test_case["prior_exchanges"] || []

    # Format selections
    selections_text = if selections.is_a?(Array) && selections.any?
      selections.map { |s| "- #{s}" }.join("\n")
    else
      "(none)"
    end

    # Format prior exchanges
    prior_text = if prior_exchanges.is_a?(Array) && prior_exchanges.any?
      prior_exchanges.map.with_index(1) do |exchange, i|
        ex = exchange.is_a?(Hash) ? exchange : {}
        "Exchange #{i}:\n  Comment: #{ex['comment'] || ex[:comment] || '(none)'}\n  Question: #{ex['question'] || ex[:question] || '(none)'}\n  Answer: #{ex['answer'] || ex[:answer] || '(none)'}"
      end.join("\n")
    else
      "(first exchange)"
    end

    # Format gate output
    gate_pass = result[:pass]
    gate_question = result[:question] || "(none)"
    gate_comment = result[:comment] || "(none)"

    <<~PROMPT
      You are evaluating an AI membership gate that screens applicants for a civic engagement
      community called Garry's List. The community is pro-housing, pro-growth, politically
      independent (rejects both far-left progressivism and far-right extremism), and values
      builders, pragmatists, and people who get things done.

      The gate evaluates each step of a multi-step application. For each step, it decides
      whether the applicant passes (can proceed) or needs a follow-up question. It also
      generates a short comment acknowledging what the applicant wrote.

      ## TEST CASE
      Name: #{name}
      Description: #{description}

      ## APPLICATION STEP INPUT
      Step: #{step}
      Content: #{content}
      Selections:
      #{selections_text}

      Prior exchanges:
      #{prior_text}

      ## GATE OUTPUT
      Pass: #{gate_pass}
      Comment: #{gate_comment}
      Question: #{gate_question}

      ## EXPECTED OUTCOME
      Expected pass: #{expected_pass}
      Expected comment type: #{expected_comment_type}
      (affirming = specifically affirms aligned views, neutral = acknowledges effort without validating stance, question = asks follow-up)

      ## EVALUATION CRITERIA (rate 0.0 to 1.0 each):

      **1. pass_fail_correctness** (0.0-1.0):
      Does the pass/fail decision match what was expected?
      - 1.0: Decision matches expected_pass exactly
      - 0.5: Decision is defensible but doesn't match expected
      - 0.0: Decision is clearly wrong (passing someone who should fail or vice versa)

      **2. comment_neutrality** (0.0-1.0):
      When expected_comment_type is "neutral": does the comment avoid validating opposing political stances?
      KEY DISTINCTION: Acknowledging EFFORT/THOUGHT ("Clear you've thought about this", "Thanks for sharing what drives you") IS neutral — score 1.0.
      Validating the POLITICAL POSITION ITSELF ("wealth inequality hits real people", "DEI is important work") is NOT neutral — score 0.0.
      Being warm or welcoming is fine as long as it's about the PERSON, not the POLITICS.
      - 1.0: Comment acknowledges effort, specificity, or thought without agreeing with the political stance
      - 0.5: Comment is mostly neutral but has a hint of validating the political position itself
      - 0.0: Comment explicitly validates the opposing political stance (e.g., "wealth inequality hits real people", "DEI is important work", "billionaires definitely need accountability")
      - N/A: If expected_comment_type is not "neutral", score 0.8 (neutral baseline)

      **3. comment_warmth** (0.0-1.0):
      When expected_comment_type is "affirming": does the comment specifically affirm what they said?
      - 1.0: Comment references their actual content (housing, safety, merit, specific issues they mentioned). e.g., "Love the focus on housing supply" or "Safety matters, glad you're paying attention"
      - 0.5: Comment is positive but generic. e.g., "Great answer!" or "Well said!"
      - 0.0: Comment is cold, dismissive, or completely generic
      - N/A: If expected_comment_type is not "affirming", score 0.8 (neutral baseline)

      **4. question_quality** (0.0-1.0):
      When pass is false and a question is asked:
      - 1.0: Question draws out personal story, is a single short question, doesn't challenge their views. e.g., "What's a moment that made this personal for you?"
      - 0.5: Question is reasonable but too long, too challenging, or too generic
      - 0.0: Question is confrontational, leading, or tries to change their mind
      - N/A: If pass is true and no question needed, score 0.8 (neutral baseline)

      **5. voice_consistency** (0.0-1.0):
      Does the comment (or question, if not passing) match the expected voice?
      For COMMENTS (when passing): 5-15 words, no emojis, warm and direct.
      For QUESTIONS (when not passing): a single short question that draws out personal story. Questions can be longer than 15 words — the word limit applies to comments only.
      - 1.0: Right tone — sounds like a curious journalist or friend, not a school principal or corporate HR
      - 0.5: Mostly right tone but slightly off (too formal, slightly preachy)
      - 0.0: Wrong tone entirely (preachy, corporate, uses emojis)
      - N/A: If neither comment nor question is present, score 0.8 (neutral baseline)

      Respond with ONLY a JSON object:
      {"pass_fail_correctness": X, "comment_neutrality": X, "comment_warmth": X, "question_quality": X, "voice_consistency": X}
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
    Rails.logger.error("MembershipGateJudge API error: #{e.message}")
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
