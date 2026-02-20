# Determines which analysis pipeline to run for a given article.
#
# Combines publication outlet_mode with per-article classification
# to produce an analysis_mode for the ArticleBiasAnalysisJob.
#
#   ContentRoutingService.new(content_source).route → analysis_mode
#     │
#     ├─ outlet_mode=commentary → 'commentary'
#     ├─ outlet_mode=dual       → 'dual'
#     └─ outlet_mode=news       → classify article:
#                                   opinion/editorial/advocacy → 'commentary'
#                                   news/analysis              → 'news'
#
# Returns: { analysis_mode:, content_type:, classification: }
#   analysis_mode  — 'news', 'commentary', or 'dual'
#   content_type   — article classification (news/opinion/editorial/analysis/advocacy)
#   classification — full result from ArticleContentClassifier
class ContentRoutingService
  include VerboseLogging

  def initialize(content_source)
    @source = content_source
    @publication = content_source.publication
  end

  def route
    outlet_mode = @publication&.outlet_mode || "news"

    log "[ContentRoutingService].route - outlet_mode=#{outlet_mode}, source=#{@source.id}"

    case outlet_mode
    when "commentary"
      classification = classify_article
      build_result("commentary", classification)
    when "dual"
      classification = classify_article
      build_result("dual", classification)
    when "news"
      classification = classify_article
      analysis_mode = opinion_type?(classification[:content_type]) ? "commentary" : "news"
      build_result(analysis_mode, classification)
    else
      # Unknown outlet_mode — default to news classification
      classification = classify_article
      analysis_mode = opinion_type?(classification[:content_type]) ? "commentary" : "news"
      build_result(analysis_mode, classification)
    end
  end

  private

  def classify_article
    ArticleContentClassifier.new(@source).classify
  end

  def opinion_type?(content_type)
    %w[opinion editorial advocacy].include?(content_type)
  end

  def build_result(analysis_mode, classification)
    log "[ContentRoutingService].route - result: analysis_mode=#{analysis_mode}, content_type=#{classification[:content_type]}"

    {
      analysis_mode: analysis_mode,
      content_type: classification[:content_type],
      classification: classification
    }
  end
end
