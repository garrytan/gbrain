# frozen_string_literal: true

# PostGenerationJudge uses LLM-as-judge to evaluate generated blog posts
# Evaluates subjective quality dimensions like voice fidelity, embed usage, and attribution
class PostGenerationJudge
  MODEL = "claude-sonnet-4-20250514"

  CRITERIA = {
    no_embed_repetition: {
      description: "Text around {{tweet:URL}} embeds does NOT repeat the tweet content. The embed shows the full tweet, so surrounding text should add context/analysis, not echo it.",
      weight: 0.20
    },
    uses_article_facts: {
      description: "Incorporates specific facts, quotes, or numbers from linked article content when available. Should weave article data into the narrative.",
      weight: 0.20
    },
    attribution_accuracy: {
      description: "Only attributes specific claims to sources whose content was provided. Doesn't make up or hallucinate source attributions.",
      weight: 0.20
    },
    voice_fidelity: {
      description: "Sounds like Garry Tan - direct, punchy, occasionally spicy. Not corporate, journalistic, or hedging. Takes strong positions.",
      weight: 0.15
    },
    valid_structure: {
      description: "Has title, tldr, body with proper markdown. Tweet embeds use {{tweet:URL}} format correctly.",
      weight: 0.10
    },
    caption_quality: {
      description: "Featured image caption goes beyond visual description to connect the image to the article's thesis. Not just 'A photo of X' but explaining WHY the image matters to the argument.",
      weight: 0.15
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    no_embed_repetition: 0.7,
    uses_article_facts: 0.6,
    attribution_accuracy: 0.8,
    voice_fidelity: 0.6,
    valid_structure: 0.8,
    caption_quality: 0.6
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

  def determine_applicable_criteria(source_context, post = nil)
    applicable = CRITERIA.keys.dup

    # Skip uses_article_facts and attribution_accuracy if no linked article content is present
    # Check for the "## Linked Article Content" section and see if it has real content
    article_section = source_context[/## Linked Article Content\s+(.*?)(?=## Available)/m, 1] || ""

    # If article section just says "No linked articles found." or is very short, skip article-related criteria
    if article_section.strip == "No linked articles found." || article_section.strip.length < 100
      applicable.delete(:uses_article_facts)
      applicable.delete(:attribution_accuracy)
    end

    # Skip caption_quality if no image content is available
    # Check for "## Available Images" section in source context
    images_section = source_context[/## Available Images\s+(.*?)(?=##|\z)/m, 1] || ""
    if images_section.strip == "No images available." || images_section.strip.length < 50
      applicable.delete(:caption_quality)
    end

    applicable
  end

  def build_evaluation_prompt(post, source_context)
    structured = post.structured_content || {}
    body = structured['body'] || ""
    outline = post.outline || {}
    caption = outline["featured_media_caption"] || post.image_caption || ""
    post_title = post.title || ""

    # Extract URLs from source context for verification
    source_urls = source_context.scan(/https?:\/\/[^\s\)]+/).uniq

    # Extract article section from source context (between "## Linked Article Content" and "## Available Tweets")
    article_section = source_context[/## Linked Article Content\s+(.*?)(?=## Available)/m, 1] || ""

    <<~PROMPT
      You are evaluating a generated blog post. Rate each criterion 0.0 to 1.0.

      ## POST TITLE:
      #{post_title}

      ## FEATURED IMAGE CAPTION:
      #{caption.presence || "(no caption)"}

      ## SOURCE URLS PROVIDED TO GENERATOR:
      #{source_urls.join("\n")}

      ## LINKED ARTICLE CONTENT PROVIDED TO GENERATOR:
      #{article_section.truncate(4000)}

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
      This measures whether the post USES SPECIFIC FACTS from the linked article content.
      - Look at "LINKED ARTICLE CONTENT" above for what was provided
      - Compare to the GENERATED POST BODY
      - Score 1.0 if: Post includes 3+ specific facts/names/quotes FROM the article (with inline links)
      - Score 0.7 if: Post includes 2 specific facts from the article
      - Score 0.4 if: Post includes 1 specific fact from the article
      - Score 0.0 if: Post only uses information from tweets, ignores article content

      Facts to look for from the article:
      - Specific names (politicians, organizations, parties)
      - Policy proposals or positions described in detail
      - Endorsements mentioned
      - Background context (previous roles, history)

      **3. attribution_accuracy** (0.0-1.0):
      - Every fact from an external source MUST have an inline link [Source](url)
      - If "Chronicle" or "SF Chronicle" appears, there MUST be a link to sfchronicle.com
      - Score 1.0 if all sources are properly linked
      - Score 0.5 if some sources mentioned without links
      - Score 0.0 if sources mentioned with no links

      **4. voice_fidelity** (0.0-1.0):
      - Score 1.0 if punchy, direct, takes strong positions
      - Score 0.5 if somewhat neutral or hedging
      - Score 0.0 if reads like corporate PR or neutral journalism

      **5. valid_structure** (0.0-1.0):
      - Score 1.0 if has proper markdown, {{tweet:URL}} embeds formatted correctly
      - Score 0.0 if malformed

      **6. caption_quality** (0.0-1.0):
      Look at the FEATURED IMAGE CAPTION above.
      - Score 1.0 if: Caption explains WHY the image matters to the article's argument (not just what's shown). Example: "The contrast says it all: inherited wealth toasts champagne while workers build engines. This is the real class war."
      - Score 0.7 if: Caption goes beyond visual description but connection to thesis is implicit
      - Score 0.4 if: Caption only describes the image without connecting to the argument. Example: "A photo of people at a meeting"
      - Score 0.0 if: No caption provided

      A good caption should answer: "Why does this image matter to the article's point?"

      Respond with ONLY a JSON object:
      {"no_embed_repetition": X, "uses_article_facts": X, "attribution_accuracy": X, "voice_fidelity": X, "valid_structure": X, "caption_quality": X}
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
