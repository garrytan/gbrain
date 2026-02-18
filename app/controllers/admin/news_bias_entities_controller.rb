class Admin::NewsBiasEntitiesController < Admin::BaseController
  # GET /admin/news_bias/entities
  def index
    scope = Entity.with_mention_stats
    scope = scope.search(params[:q]) if params[:q].present?
    @pagy, @entities = pagy(scope, limit: 25)
    @total_entities = Entity.count
  end

  # GET /admin/news_bias/entities/:id
  def show
    @entity = Entity.find(params[:id])
    @publication_stats = @entity.publication_stats.to_a
    @stats = compute_entity_stats(@entity)
    @pagy, @analyses = pagy(
      @entity.article_analyses.where(status: "completed")
        .includes(:content_source, :publication)
        .order(created_at: :desc),
      limit: 25
    )
  end

  private

  def compute_entity_stats(entity)
    analyses = entity.article_analyses.where(status: "completed")
    {
      total_mentions: analyses.count,
      avg_bias: analyses.average(:bias_score)&.round || 0,
      avg_quality: analyses.average(:quality_score)&.round || 0,
      publications_count: analyses.distinct.count(:publication_id)
    }
  end
end
