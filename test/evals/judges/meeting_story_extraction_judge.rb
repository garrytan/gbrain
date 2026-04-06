# frozen_string_literal: true

# LLM-as-judge for meeting story extraction quality.
# Evaluates whether extracted story leads are specific, named, and grounded in evidence.
#
class MeetingStoryExtractionJudge
  JUDGE_PROMPT = <<~PROMPT
    You are evaluating the quality of story leads extracted from a government meeting.

    Score each criterion 0-10 and explain your reasoning in one sentence.

    CRITERIA:
    1. SPECIFICITY: Do headlines name specific people, amounts, or actions? (not "Board discusses housing")
    2. EVIDENCE: Are editorial briefs grounded in quotes and facts from the meeting?
    3. SCORING: Do worthiness scores reflect actual newsworthiness? (routine items < 40, real stories > 70)
    4. RAG_INTEGRATION: When background context was provided, does the editorial brief reference it?
    5. DEDUP: Are the story leads distinct from each other? (no duplicate stories with different headlines)

    Return a JSON object:
    {
      "specificity": {"score": N, "reasoning": "..."},
      "evidence": {"score": N, "reasoning": "..."},
      "scoring": {"score": N, "reasoning": "..."},
      "rag_integration": {"score": N, "reasoning": "..."},
      "dedup": {"score": N, "reasoning": "..."},
      "overall": N,
      "pass": true/false
    }

    Pass threshold: overall >= 7 AND no individual score below 5.
  PROMPT

  def initialize(adapter: nil)
    @adapter = adapter || AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
  end

  # Returns {scores: {...}, overall: N, pass: true/false, failures: [...]}
  def evaluate(clusters:, meeting_title:, had_rag_context: false)
    clusters_text = clusters.map.with_index(1) do |c, i|
      c = c.with_indifferent_access
      lines = ["##{i} [Score: #{c[:worthiness_score]}] #{c[:headline]}"]
      lines << "Angle: #{c[:angle]}" if c[:angle].present?
      lines << "Why: #{c[:why_interesting]}" if c[:why_interesting].present?
      lines << "Brief: #{c[:editorial_brief].to_s.truncate(500)}" if c[:editorial_brief].present?
      lines << "Evidence: #{Array(c[:evidence_preview]).map { |e| e.with_indifferent_access[:title] }.compact.join(', ')}"
      lines.join("\n")
    end.join("\n\n---\n\n")

    response = @adapter.chat(
      messages: [{
        role: "user",
        content: "#{JUDGE_PROMPT}\n\nMEETING: #{meeting_title}\nRAG CONTEXT PROVIDED: #{had_rag_context}\n\nSTORY LEADS:\n#{clusters_text}"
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
    %w[specificity evidence scoring rag_integration dedup].each do |criterion|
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
