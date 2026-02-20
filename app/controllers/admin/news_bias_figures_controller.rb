class Admin::NewsBiasFiguresController < Admin::BaseController
  # GET /admin/news_bias/figures
  def index
    scope = Figure.with_sentiment_stats
    scope = scope.search(params[:q]) if params[:q].present?
    @pagy, @figures = pagy(scope, limit: 25)
    @total_figures = Figure.count
  end

  # GET /admin/news_bias/figures/:id
  def show
    @figure = Figure.find(params[:id])
    @publication_stats = @figure.publication_sentiment_stats.to_a
    @stats = compute_figure_stats(@figure)
    @recent_evidence = @figure.article_figure_mentions
      .where.not(evidence: nil)
      .joins(:article_analysis)
      .where(article_analyses: { status: "completed" })
      .includes(article_analysis: [:content_source, :publication])
      .order("article_figure_mentions.created_at DESC")
      .limit(10)
    @pagy, @analyses = pagy(
      @figure.article_analyses.where(status: "completed")
        .includes(:content_source, :publication, :article_figure_mentions)
        .order(created_at: :desc),
      limit: 25
    )
  end

  private

  def compute_figure_stats(figure)
    mentions = figure.article_figure_mentions.joins(:article_analysis)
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
