# frozen_string_literal: true

# PostGenerationJudge uses LLM-as-judge to evaluate generated blog posts
# Evaluates subjective quality dimensions like voice fidelity, embed usage, and attribution
class PostGenerationJudge
  MODEL = "claude-sonnet-4-20250514"

  CRITERIA = {
    no_embed_repetition: {
      description: "Text around {{tweet:URL}} embeds does NOT repeat the tweet content. The embed shows the full tweet, so surrounding text should add context/analysis, not echo it.",
      weight: 0.25
    },
    uses_article_facts: {
      description: "Incorporates specific facts, quotes, or numbers from linked article content when available. Should weave article data into the narrative.",
      weight: 0.20
    },
    attribution_accuracy: {
      description: "Only attributes specific claims to sources whose content was provided. Doesn't make up or hallucinate source attributions.",
      weight: 0.25
    },
    voice_fidelity: {
      description: "Sounds like Garry Tan - direct, punchy, occasionally spicy. Not corporate, journalistic, or hedging. Takes strong positions.",
      weight: 0.20
    },
    valid_structure: {
      description: "Has title, tldr, body with proper markdown. Tweet embeds use {{tweet:URL}} format correctly.",
      weight: 0.10
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    no_embed_repetition: 0.7,
    uses_article_facts: 0.6,
    attribution_accuracy: 0.8,
    voice_fidelity: 0.6,
    valid_structure: 0.8
  }.freeze

  def initialize(model: MODEL)
    @model = model
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

  # Evaluate a generated post against quality criteria
  # @param post [Post] The generated post object
  # @param source_context [String] The source content provided to the generator
  # @param criteria [Hash] Optional threshold overrides
  # @return [Hash] { passed:, scores:, failures:, raw_response: }
  def evaluate(post, source_context, criteria = {})
    thresholds = DEFAULT_THRESHOLDS.merge(criteria.transform_keys(&:to_sym))

    # Detect which criteria are applicable based on content
    applicable_criteria = determine_applicable_criteria(source_context)

    prompt = build_evaluation_prompt(post, source_context)
    response = call_judge(prompt)
    scores = parse_scores(response)

    failures = []
    scores.each do |criterion, score|
      # Skip criteria that aren't applicable (e.g., uses_article_facts when no articles)
      next unless applicable_criteria.include?(criterion)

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

  def determine_applicable_criteria(source_context)
    applicable = CRITERIA.keys.dup

    # Skip uses_article_facts if no non-tweet URLs are present
    source_urls = source_context.scan(/https?:\/\/[^\s\)]+/).uniq
    non_tweet_urls = source_urls.reject { |url| url.include?("x.com/") || url.include?("twitter.com/") }

    if non_tweet_urls.empty?
      applicable.delete(:uses_article_facts)
    end

    applicable
  end

  def build_evaluation_prompt(post, source_context)
    structured = post.structured_content || {}
    body = structured['body'] || ""

    # Extract URLs from source context for verification
    source_urls = source_context.scan(/https?:\/\/[^\s\)]+/).uniq

    <<~PROMPT
      You are evaluating a generated blog post. Rate each criterion 0.0 to 1.0.

      ## SOURCE URLS PROVIDED TO GENERATOR:
      #{source_urls.join("\n")}

      ## GENERATED POST BODY:
      #{body}

      ## SCORING INSTRUCTIONS (be precise):

      **1. no_embed_repetition** (0.0-1.0):
      - Find each {{tweet:URL}} embed in the body
      - Check if the paragraph BEFORE or AFTER the embed repeats the tweet's content
      - Score 1.0 if embeds are introduced with context (not repetition)
      - Score 0.5 if some repetition exists
      - Score 0.0 if the text around embeds just echoes what the tweet says

      **2. uses_article_facts** (0.0-1.0):
      - Count inline markdown links in the body: [text](url)
      - If 3+ links to source URLs → score 1.0
      - If 2 links → score 0.7
      - If 1 link → score 0.4
      - If 0 links → score 0.0

      **3. attribution_accuracy** (0.0-1.0):
      - Look for mentions of specific news sources: Chronicle, Examiner, Times, etc.
      - If "Chronicle" or "SF Chronicle" appears WITHOUT a link to sfchronicle.com in source URLs → score 0.0
      - If "Examiner" appears WITHOUT a link to sfexaminer.com in source URLs → score 0.0
      - If the only sources mentioned are GrowSF and SF Treasurer (which ARE in source URLs) → score 1.0
      - Vague phrases like "economists say" or "critics argue" are FINE (no specific source)
      - Having inline links like [GrowSF reports](url) is CORRECT attribution → score 1.0

      **4. voice_fidelity** (0.0-1.0):
      - Score 1.0 if punchy, direct, takes strong positions
      - Score 0.5 if somewhat neutral or hedging
      - Score 0.0 if reads like corporate PR or neutral journalism

      **5. valid_structure** (0.0-1.0):
      - Score 1.0 if has proper markdown, {{tweet:URL}} embeds formatted correctly
      - Score 0.0 if malformed

      Respond with ONLY a JSON object:
      {"no_embed_repetition": X, "uses_article_facts": X, "attribution_accuracy": X, "voice_fidelity": X, "valid_structure": X}
    PROMPT
  end

  def call_judge(prompt)
    response = @client.messages.create(
      model: @model,
      max_tokens: 500,
      messages: [{ role: "user", content: prompt }]
    )

    response.content.first.text
  rescue => e
    Rails.logger.error("PostGenerationJudge API error: #{e.message}")
    "{}"
  end

  def parse_scores(response)
    # Extract JSON from response
    json_match = response.match(/\{[^}]+\}/)
    return {} unless json_match

    parsed = JSON.parse(json_match[0], symbolize_names: true)
    parsed.transform_values(&:to_f)
  rescue JSON::ParserError
    {}
  end
end
