# Classifies articles as news vs opinion/commentary/editorial/advocacy.
#
# Cascading signal detection (cheapest first):
#
#   classify(content_source) → { content_type, confidence, reason, reasoning }
#     │
#     ├─ 1. url_signal        → /opinion/, /editorial/, etc.
#     ├─ 2. metadata_signal   → sections, eyebrows, sailthru.tags
#     ├─ 3. author_signal     → "Editorial Board", "readers"
#     ├─ 4. title_signal      → "Opinion:" prefix
#     ├─ 5. source_type_signal → blog_post → opinion
#     └─ 6. llm_classify      → Haiku judge (first ~2000 chars + title + author)
#
# Writes result to article_type on the caller (ArticleBiasAnalysisJob).
# Returns hash — does NOT persist directly.
#
# Cost: $0 for heuristic hits, ~$0.001 for LLM fallback (Haiku).
class ArticleContentClassifier
  include VerboseLogging

  class Error < StandardError; end

  VALID_TYPES = %w[news opinion editorial analysis advocacy].freeze

  # URL patterns that strongly indicate opinion/editorial content
  OPINION_URL_PATTERNS = %r{
    /opinion[s]?/  |
    /editorial[s]?/ |
    /op-ed[s]?/    |
    /column[s]?/   |
    /blog/         |
    /letters?[-/]  |
    /commentary/   |
    /perspective[s]?/
  }ix.freeze

  # Metadata keys and values that signal opinion content
  OPINION_METADATA_SIGNALS = {
    # SF Chronicle: sections array includes "Opinion" or "Editorials"
    "sections" => /\bopinion\b|\beditorials?\b/i,
    # SF Chronicle: eyebrows contain opinion-related strings
    "eyebrows" => /\bopinion\b|\beditorial\b|\bcommentary\b|\bcolumn\b/i,
    # SF Standard: sailthru.tags contain "category-opinion"
    "sailthru.tags" => /\bcategory-opinion\b/i,
    # Generic: article_type from metadata
    "article_type" => /\bopinion\b|\beditorial\b|\bcommentary\b/i
  }.freeze

  # Author strings that indicate institutional opinion
  OPINION_AUTHORS = [
    "editorial board",
    "the editorial board",
    "chronicle readers",
    "letters to the editor",
    "staff editorial"
  ].freeze

  # Title prefixes that signal opinion
  OPINION_TITLE_PREFIXES = [
    "Opinion:",
    "Editorial:",
    "Commentary:",
    "Op-Ed:",
    "Column:",
    "Letter:",
    "Letters:"
  ].freeze

  MAX_LLM_CONTENT = 2000

  def initialize(content_source)
    @source = content_source
  end

  # Returns { content_type:, confidence:, reason:, reasoning: }
  def classify
    log "[ArticleContentClassifier].classify - #{@source.title&.truncate(50) || @source.source_url}"

    # Cascade through heuristic signals (cheapest first)
    result = url_signal ||
             metadata_signal ||
             author_signal ||
             title_signal ||
             source_type_signal ||
             llm_classify

    log "[ArticleContentClassifier].classify - result: #{result[:content_type]} (#{result[:confidence]}, #{result[:reason]})"
    result
  end

  private

  # ─────────────────────────────────────────────────────────
  # Signal 1: URL patterns
  # ─────────────────────────────────────────────────────────

  def url_signal
    url = @source.source_url.to_s
    return nil unless url.match?(OPINION_URL_PATTERNS)

    # Determine specific type from URL
    content_type = if url.match?(/editorial/i) || url.match?(/letters?[-\/]/i)
                     "editorial"
                   else
                     "opinion"
                   end

    {
      content_type: content_type,
      confidence: "high",
      reason: "url_pattern",
      reasoning: "URL contains opinion/editorial pattern: #{url}"
    }
  end

  # ─────────────────────────────────────────────────────────
  # Signal 2: Metadata fields
  # ─────────────────────────────────────────────────────────

  def metadata_signal
    meta = @source.metadata
    return nil if meta.blank?

    OPINION_METADATA_SIGNALS.each do |key, pattern|
      value = deep_metadata_lookup(meta, key)
      next if value.blank?

      if value.to_s.match?(pattern)
        return {
          content_type: "opinion",
          confidence: "high",
          reason: "metadata_signal",
          reasoning: "Metadata #{key}=#{value.to_s.truncate(80)} matches opinion pattern"
        }
      end
    end

    nil
  end

  # ─────────────────────────────────────────────────────────
  # Signal 3: Author patterns
  # ─────────────────────────────────────────────────────────

  def author_signal
    author = @source.author.to_s.strip.downcase
    return nil if author.blank?

    if OPINION_AUTHORS.any? { |pattern| author.include?(pattern) }
      return {
        content_type: "editorial",
        confidence: "high",
        reason: "author_signal",
        reasoning: "Author '#{@source.author}' matches editorial board / reader pattern"
      }
    end

    nil
  end

  # ─────────────────────────────────────────────────────────
  # Signal 4: Title prefix
  # ─────────────────────────────────────────────────────────

  def title_signal
    title = @source.title.to_s.strip
    return nil if title.blank?

    matching_prefix = OPINION_TITLE_PREFIXES.find { |prefix| title.start_with?(prefix) }
    return nil unless matching_prefix

    {
      content_type: "opinion",
      confidence: "high",
      reason: "title_signal",
      reasoning: "Title starts with '#{matching_prefix}': #{title.truncate(80)}"
    }
  end

  # ─────────────────────────────────────────────────────────
  # Signal 5: Source type (blog_post = opinion)
  # ─────────────────────────────────────────────────────────

  def source_type_signal
    return nil unless @source.source_type == "blog_post"

    {
      content_type: "opinion",
      confidence: "high",
      reason: "source_type_signal",
      reasoning: "Source type is blog_post — classified as opinion"
    }
  end

  # ─────────────────────────────────────────────────────────
  # Signal 6: LLM judge (Haiku — ~$0.001)
  # ─────────────────────────────────────────────────────────

  def llm_classify
    content = @source.ai_readable_content
    if content.blank? || content.length < 100
      return {
        content_type: "news",
        confidence: "low",
        reason: "default",
        reasoning: "Content too short for classification (#{content.to_s.length} chars), defaulting to news"
      }
    end

    log "[ArticleContentClassifier].llm_classify - calling Haiku"

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    response = llm.chat(
      system: LLM_SYSTEM_PROMPT,
      messages: [{ role: :user, content: build_llm_prompt(content) }],
      tools: [CLASSIFY_TOOL],
      tool_choice: { type: "tool", name: "classify_content" },
      max_tokens: 500
    )

    input = extract_tool_input(response)
    content_type = input[:content_type].to_s.downcase

    # Validate — fall back to news if LLM returns unexpected value
    unless VALID_TYPES.include?(content_type)
      log "[ArticleContentClassifier].llm_classify - unexpected type '#{content_type}', defaulting to news"
      content_type = "news"
    end

    {
      content_type: content_type,
      confidence: input[:confidence].to_s.downcase,
      reason: "llm_judge",
      reasoning: input[:reasoning].to_s
    }
  rescue => e
    log "[ArticleContentClassifier].llm_classify - error: #{e.class}: #{e.message}"
    {
      content_type: "news",
      confidence: "low",
      reason: "llm_error",
      reasoning: "LLM classification failed (#{e.class}), defaulting to news"
    }
  end

  # ─────────────────────────────────────────────────────────
  # LLM Prompts & Tool
  # ─────────────────────────────────────────────────────────

  LLM_SYSTEM_PROMPT = <<~PROMPT.freeze
    You are classifying a news article or commentary piece. Determine whether it is:

    - **news**: Factual reporting. Quotes sources, presents events, attributes claims.
      Uses inverted pyramid structure. Author's opinion is NOT evident.
    - **opinion**: Author expresses their own views. Uses "I think", "we should",
      advocates for positions. May use evidence but conclusion is the author's.
    - **editorial**: Institutional opinion (from the publication's editorial board).
      Usually unsigned or credited to "Editorial Board" / "The Editors".
    - **analysis**: Deep examination of a topic. Goes beyond event reporting to explain
      context, causes, and implications. Author's framing is evident but doesn't
      explicitly advocate for a position.
    - **advocacy**: Explicitly calls for action, policy change, or mobilization.
      Stronger than opinion — includes calls to action, petitions, or organizing.

    Focus on the WRITING STYLE and STRUCTURE, not just the topic. A controversial topic
    can still be news if reported factually. A mundane topic can be opinion if the
    author injects their views.
  PROMPT

  CLASSIFY_TOOL = {
    name: "classify_content",
    description: "Classify the article's content type",
    input_schema: {
      type: "object",
      properties: {
        content_type: {
          type: "string",
          enum: VALID_TYPES,
          description: "The content type classification"
        },
        confidence: {
          type: "string",
          enum: %w[high medium low],
          description: "Confidence in the classification"
        },
        reasoning: {
          type: "string",
          description: "Brief explanation for the classification (1-2 sentences)"
        }
      },
      required: %w[content_type confidence reasoning]
    }
  }.freeze

  def build_llm_prompt(content)
    parts = []
    parts << "TITLE: #{@source.title}" if @source.title.present?
    parts << "AUTHOR: #{@source.author}" if @source.author.present?
    parts << "PUBLICATION: #{@source.publication&.name}" if @source.publication.present?
    parts << ""
    parts << "ARTICLE TEXT (first #{MAX_LLM_CONTENT} chars):"
    parts << content.truncate(MAX_LLM_CONTENT)
    parts.join("\n")
  end

  def extract_tool_input(response)
    tool_use = response[:tool_use]&.first
    raise Error, "No classify_content response from LLM" unless tool_use

    input = tool_use[:input]
    input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys
  end

  # Handles nested metadata keys like "sailthru.tags"
  def deep_metadata_lookup(meta, key)
    parts = key.split(".")
    value = meta
    parts.each do |part|
      value = value.is_a?(Hash) ? (value[part] || value[part.to_sym]) : nil
      break if value.nil?
    end
    value
  end
end
