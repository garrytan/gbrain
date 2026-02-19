class Admin::PublicationsController < Admin::BaseController
  def index
    @publications = Publication.order(updated_at: :desc)
    @bias_stats = ArticleAnalysis.publication_stats.index_by(&:id)
  end

  def show
    @publication = Publication.find(params[:id])
    @current_crawl = @publication.current_crawl
    @recent_crawls = @publication.crawl_runs.recent
    @recent_sources = @publication.content_sources.order(created_at: :desc).limit(10)
    completed = @publication.article_analyses.completed
    @bias_stats = {
      analyzed_count: completed.count,
      avg_bias: completed.average(:bias_score)&.round || 0,
      avg_quality: completed.average(:quality_score)&.round || 0
    }
  end

  def new
    @publication = Publication.new
  end

  def create
    @publication = Publication.new(publication_params)
    if @publication.save
      redirect_to admin_publication_path(@publication), notice: "Publication created."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def edit
    @publication = Publication.find(params[:id])
  end

  def update
    @publication = Publication.find(params[:id])
    if @publication.update(publication_params)
      redirect_to admin_publication_path(@publication), notice: "Publication updated."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def destroy
    @publication = Publication.find(params[:id])
    @publication.destroy
    redirect_to admin_publications_path, notice: "Publication deleted."
  end

  def analyze
    @publication = Publication.find(params[:id])
    PublicationAnalyzeJob.perform_later(@publication.id)
    redirect_to admin_publication_path(@publication), notice: "Analysis started in background."
  end

  def sync
    @publication = Publication.find(params[:id])
    PublicationSyncJob.perform_later(@publication.id)
    redirect_to admin_publication_path(@publication), notice: "Sync started in background."
  end

  def sync_all
    count = 0
    Publication.active.find_each do |pub|
      PublicationSyncJob.perform_later(pub.id)
      count += 1
    end
    redirect_to admin_publications_path, notice: "Sync queued for #{count} publications."
  end

  private

  def publication_params
    params.require(:publication).permit(
      :name, :root_url, :source_type, :active, :organization_id, :outlet_mode,
      :scraper_type, :max_articles_per_sync, :affinity_score,
      :pagination_pattern, :article_link_selector, :content_selector,
      :title_selector, :author_selector, :date_selector, :date_format,
      :requires_js, :crawl_delay_ms
    )
  end
end
