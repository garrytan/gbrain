class Admin::NewsBiasFiguresController < Admin::BaseController
  # GET /admin/news_bias/figures
  def index
    scope = Figure.with_mention_stats
    scope = scope.search(params[:q]) if params[:q].present?
    @pagy, @figures = pagy(scope, limit: 25)
    @total_figures = Figure.count
  end

  # GET /admin/news_bias/figures/:id
  def show
    @figure = Figure.find(params[:id])
    @publication_stats = @figure.publication_stats.to_a
    @stats = compute_figure_stats(@figure)
    @pagy, @analyses = pagy(
      @figure.article_analyses.where(status: "completed")
        .includes(:content_source, :publication)
        .order(created_at: :desc),
      limit: 25
    )
  end

  private

  def compute_figure_stats(figure)
    analyses = figure.article_analyses.where(status: "completed")
    {
      total_mentions: analyses.count,
      avg_bias: analyses.average(:bias_score)&.round || 0,
      avg_quality: analyses.average(:quality_score)&.round || 0,
      publications_count: analyses.distinct.count(:publication_id)
    }
  end
end
