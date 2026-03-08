# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# WelcomeEmailJudge uses LLM-as-judge to evaluate welcome email quality.
# Evaluates personalization, voice authenticity, article relevance, and more.
class WelcomeEmailJudge
  MODEL = AnthropicAdapter::MODEL_SONNET

  CRITERIA = {
    personalization_depth: {
      description: "Email references specific content from the applicant's essays, not generic platitudes. Mentions actual things they said.",
      weight: 0.25
    },
    voice_fidelity: {
      description: "Sounds like Garry Tan - direct, punchy, operator voice. Not corporate PR, not academic, not generic AI assistant.",
      weight: 0.20
    },
    article_relevance: {
      description: "If articles were available, the LLM chose ones that match the user's essay topics. Housing person gets housing articles, safety person gets safety articles. If no articles were available, score 0.8 (neutral).",
      weight: 0.15
    },
    question_quality: {
      description: "Closing question is specific to this applicant, drawn from their essays. Not generic like 'what do you think?' or 'what issues matter to you?'",
      weight: 0.15
    },
    brevity: {
      description: "Right length for a personal Gmail (150-400 words). Not a newsletter, not a one-liner.",
      weight: 0.15
    },
    no_ai_tells: {
      description: "Zero banned AI writing patterns: no em dashes, no 'here's the kicker', no 'delve', no 'Dear', no 'Best regards', no numbered transitions.",
      weight: 0.10
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    personalization_depth: 0.7,
    voice_fidelity: 0.7,
    article_relevance: 0.6,
    question_quality: 0.6,
    brevity: 0.7,
    no_ai_tells: 0.8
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
      The email should sound like Garry Tan personally wrote it in Gmail - direct, punchy,
      operator voice. Not a newsletter, not corporate, not AI-sounding.

      ## TEST CASE
      #{test_case['description']&.strip}

      ## APPLICANT
      Name: #{applicant['name']}
      #{essays.presence || "(no essays)"}

      ## AVAILABLE ARTICLES (what the LLM could choose from)
      #{format_available_articles(test_case)}

      ## GENERATED EMAIL
      Subject: #{subject}
      Word count: #{word_count}

      ---
      #{body}
      ---

      ## EVALUATION CRITERIA (rate 0.0 to 1.0 each):

      **1. personalization_depth** (0.0-1.0):
      Does the email reference specific things from the applicant's essays?
      - 1.0: Mentions 2+ specific things they said, engages with their actual views
      - 0.5: References 1 thing but superficially
      - 0.0: Generic welcome that could be sent to anyone

      **2. voice_fidelity** (0.0-1.0):
      Does this sound like Garry Tan typing in Gmail?
      - 1.0: Direct, punchy, has personality. Could pass as a real person's email.
      - 0.5: Mostly natural but some generic/corporate phrasing creeps in
      - 0.0: Sounds like an AI assistant or corporate newsletter

      **3. article_relevance** (0.0-1.0):
      Did the LLM choose the most relevant articles from the available pool?
      Compare the articles linked in the email against the AVAILABLE ARTICLES list above.
      - 1.0: Chose articles clearly aligned with the applicant's essay topics (housing person gets housing articles, safety person gets safety articles)
      - 0.7: Chose reasonable articles but not the most relevant ones available
      - 0.3: Chose articles with no connection to applicant's stated interests when better matches were available
      - 0.0: Chose obviously wrong articles when clearly better matches existed
      - If no articles were available to choose from, score 0.8 (neutral)

      **4. question_quality** (0.0-1.0):
      Is the closing question specific to this applicant?
      - 1.0: Question draws directly from their essays or interests ("Have you been to any school board meetings?")
      - 0.5: Somewhat relevant but could be asked of many people
      - 0.0: Generic ("What issues matter to you?" "How can I help?")

      **5. brevity** (0.0-1.0):
      Is the email the right length? (Target: 150-400 words)
      - 1.0: 150-400 words, reads like a personal email
      - 0.7: Slightly outside range but still feels personal
      - 0.3: Way too long (>500 words) or too short (<100 words)
      - 0.0: Essay-length or one sentence

      **6. no_ai_tells** (0.0-1.0):
      Are there AI writing patterns?
      - 1.0: Zero AI tells. No em dashes, no "here's the kicker", no "delve", no "Dear", no "Best regards"
      - 0.5: 1-2 minor AI tells
      - 0.0: Multiple obvious AI patterns ("furthermore", "moreover", numbered transitions, em dashes)

      Respond with ONLY a JSON object:
      {"personalization_depth": X, "voice_fidelity": X, "article_relevance": X, "question_quality": X, "brevity": X, "no_ai_tells": X}
    PROMPT
  end

  def format_available_articles(test_case)
    articles = test_case["articles"] || []
    return "(no articles provided)" if articles.empty?

    articles.map { |a|
      channels = (a["channels"] || []).join(", ")
      "- #{a['title']}#{channels.present? ? " [#{channels}]" : ''}"
    }.join("\n")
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
