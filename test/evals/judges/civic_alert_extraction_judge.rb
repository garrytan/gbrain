# frozen_string_literal: true

# LLM-as-judge for civic alert extraction quality.
# Evaluates whether extracted alerts are forward-looking CTAs with deadlines,
# concrete actions, and issue framing — not backward-looking news summaries.
#
class CivicAlertExtractionJudge
  JUDGE_PROMPT = <<~PROMPT
    You are evaluating the quality of civic alerts extracted from a government meeting.
    Civic alerts are calls to action for members of a civic engagement platform.

    Every alert MUST be forward-looking: it describes something that hasn't happened yet
    and tells members what they can DO about it. Backward-looking alerts ("Board approved X")
    are failures unless they include a concrete next step with a future deadline.

    Score each criterion 0-10 and explain your reasoning in one sentence.

    CRITERIA:
    1. FORWARD_LOOKING: Is every alert about a future event/deadline? (not "X was approved yesterday")
    2. ACTIONABILITY: Does each alert tell members exactly what to do? (attend, email, call, show up)
    3. DEADLINE_SPECIFICITY: Does each alert have a specific date/time for the action deadline?
    4. ISSUE_FRAMING: Does each alert explain WHY this matters for civic engagement? (not just what happened)
    5. NO_HALLUCINATION: Are dates, locations, and details grounded in the meeting content? (no fabricated info)

    Return a JSON object:
    {
      "forward_looking": {"score": N, "reasoning": "..."},
      "actionability": {"score": N, "reasoning": "..."},
      "deadline_specificity": {"score": N, "reasoning": "..."},
      "issue_framing": {"score": N, "reasoning": "..."},
      "no_hallucination": {"score": N, "reasoning": "..."},
      "overall": N,
      "pass": true/false
    }

    Pass threshold: overall >= 7 AND no individual score below 5.
    If ANY alert is purely backward-looking with no forward action, FORWARD_LOOKING must score below 5.
  PROMPT

  def initialize(adapter: nil)
    @adapter = adapter || AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
  end

  # Returns {scores: {...}, overall: N, pass: true/false, failures: [...]}
  def evaluate(alerts:, meeting_title:, meeting_date:)
    alerts_text = alerts.map.with_index(1) do |a, i|
      a = a.with_indifferent_access
      lines = ["##{i} [Score: #{a[:score]}] #{a[:headline]}"]
      lines << "Summary: #{a[:summary].to_s.truncate(500)}" if a[:summary].present?
      lines << "CTA: #{a[:cta_text]}" if a[:cta_text].present?
      lines << "Issue framing: #{a[:issue_framing]}" if a[:issue_framing].present?
      lines << "Action deadline: #{a[:action_deadline]}" if a[:action_deadline].present?
      lines.join("\n")
    end.join("\n\n---\n\n")

    response = @adapter.chat(
      messages: [{
        role: "user",
        content: "#{JUDGE_PROMPT}\n\nMEETING: #{meeting_title}\nMEETING DATE: #{meeting_date}\n\nCIVIC ALERTS:\n#{alerts_text}"
      }],
      max_tokens: 1024
    )

    parse_judge_response(response[:content])
  end

  private

  def parse_judge_response(content)
    json = content.match(/\{.*\}/m)&.[](0)
    return { scores: {}, overall: 0, pass: false, failures: ["Judge returned no parseable JSON"] } unless json

    parsed = JSON.parse(json).with_indifferent_access
    overall = parsed[:overall].to_i
    pass = parsed[:pass]

    failures = []
    %w[forward_looking actionability deadline_specificity issue_framing no_hallucination].each do |criterion|
      score = parsed.dig(criterion, :score) || parsed.dig(criterion, "score")
      if score && score.to_i < 5
        failures << "#{criterion}: #{score}/10 — #{parsed.dig(criterion, :reasoning) || parsed.dig(criterion, "reasoning")}"
      end
    end

    failures << "Overall score #{overall}/10 below threshold (7)" if overall < 7

    { scores: parsed, overall: overall, pass: pass && failures.empty?, failures: failures }
  rescue JSON::ParserError => e
    { scores: {}, overall: 0, pass: false, failures: ["Judge JSON parse error: #{e.message}"] }
  end
end
