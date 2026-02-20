class Admin::NewsBiasEntitiesController < Admin::BaseController
  # GET /admin/news_bias/entities
  def index
    scope = Entity.with_sentiment_stats
    scope = scope.search(params[:q]) if params[:q].present?
    @pagy, @entities = pagy(scope, limit: 25)
    @total_entities = Entity.count
  end

  # GET /admin/news_bias/entities/:id
  def show
    @entity = Entity.find(params[:id])
    @publication_stats = @entity.publication_sentiment_stats.to_a
    @stats = compute_entity_stats(@entity)
    @recent_evidence = @entity.article_entity_mentions
      .where.not(evidence: nil)
      .joins(:article_analysis)
      .where(article_analyses: { status: "completed" })
      .includes(article_analysis: [:content_source, :publication])
      .order("article_entity_mentions.created_at DESC")
      .limit(10)
    @pagy, @analyses = pagy(
      @entity.article_analyses.where(status: "completed")
        .includes(:content_source, :publication, :article_entity_mentions)
        .order(created_at: :desc),
      limit: 25
    )
  end

  private

  def compute_entity_stats(entity)
    mentions = entity.article_entity_mentions.joins(:article_analysis)
      .where(article_analyses: { status: "completed" })
    total = mentions.count
    {
      total_mentions: total,
      positive_pct: total > 0 ? (mentions.where(sentiment: "positive").count * 100.0 / total).round : 0,
      negative_pct: total > 0 ? (mentions.where(sentiment: "negative").count * 100.0 / total).round : 0,
      neutral_pct: total > 0 ? (mentions.where(sentiment: "neutral").count * 100.0 / total).round : 0,
      avg_intensity: mentions.average(:intensity)&.round(1) || 0,
      publications_count: mentions.joins(:article_analysis).distinct.count("article_analyses.publication_id"),
      role_breakdown: mentions.group(:role).count,
      framing_breakdown: mentions.where.not(framing: nil).group(:framing).count
    }
  end
end
