# Base class for two-pass LLM article analysis pipelines.
#
# Shared infrastructure:
#   - Content preparation and length guards
#   - LLM tool input extraction
#   - Token tracking
#   - Violation counting
#   - VerboseLogging
#
# Subclass defines: prompts, tools, analyze! orchestration, result mapping.
#
# ┌──────────────────────────┐
# │  ArticleAnalyzerBase     │
# │  • initialize            │
# │  • effective_content     │
# │  • extract_tool_input    │
# │  • track_tokens          │
# │  • count_violations      │
# │  • sanitize_topic_tags   │
# ├──────────────────────────┤
# │                          │
# │  ┌────────────────────┐  │
# │  │ArticleBiasAnalyzer │  │  ← News bias detection (20 categories)
# │  └────────────────────┘  │
# │  ┌─────────────────────┐ │
# │  │ArticleCommentary    │ │  ← Commentary quality (20 categories)
# │  │Analyzer             │ │
# │  └─────────────────────┘ │
# └──────────────────────────┘
class ArticleAnalyzerBase
  include VerboseLogging

  class Error < StandardError; end

  MIN_CONTENT_LENGTH = 200
  MAX_CONTENT_LENGTH = 15_000

  # Overridable per subclass for A/B testing (P3 TODO)
  EXTRACTION_MODEL = AnthropicAdapter::MODEL_HAIKU
  JUDGMENT_MODEL = AnthropicAdapter::MODEL_SONNET

  # Fixed topic taxonomy shared by both analyzers
  TOPIC_TAGS = %w[
    policing housing education immigration homelessness transit
    public_health budget elections development environment tech_industry
    labor criminal_justice civil_rights local_government state_government
    federal_government
  ].freeze

  def initialize(content_source)
    @source = content_source
    @content = effective_content
    @total_input_tokens = 0
    @total_output_tokens = 0
  end

  # Subclasses MUST implement this
  def analyze!
    raise NotImplementedError, "#{self.class}#analyze! must be implemented"
  end

  protected

  def effective_content
    content = @source.ai_readable_content
    content&.truncate(MAX_CONTENT_LENGTH)
  end

  def validate_content!
    raise Error, "No content to analyze" if @content.blank?
    raise Error, "Content too short (#{@content.length} chars, minimum #{MIN_CONTENT_LENGTH})" if @content.length < MIN_CONTENT_LENGTH
  end

  def extract_tool_input(response, tool_name)
    tool_use = response[:tool_use]&.first
    raise Error, "No #{tool_name} response from LLM" unless tool_use

    input = tool_use[:input]
    input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys
  end

  def track_tokens(response)
    metadata = response[:metadata] || {}
    @total_input_tokens += (metadata[:input_tokens] || 0)
    @total_output_tokens += (metadata[:output_tokens] || 0)
  end

  def count_violations(violations)
    return 0 unless violations.is_a?(Hash)
    violations.count { |_, v| v.is_a?(Hash) && v["severity"].to_i > 0 }
  end

  def sanitize_topic_tags(tags)
    Array.wrap(tags).select { |t| t.is_a?(String) && TOPIC_TAGS.include?(t) }
  end

  def build_content_header
    parts = []
    parts << "ARTICLE TITLE: #{@source.title}" if @source.title.present?
    parts << "AUTHOR: #{@source.author}" if @source.author.present?
    parts << "PUBLICATION: #{@source.publication&.name}" if @source.publication.present?
    parts
  end
end
