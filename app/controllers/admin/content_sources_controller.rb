class Admin::ContentSourcesController < Admin::BaseController
  def index
    @source_type = params[:type]
    sources = ContentSource.includes(:content_chunks).order(updated_at: :desc)
    sources = sources.by_type(@source_type) if @source_type.present?

    @page = (params[:page] || 1).to_i
    @per_page = 25
    @total_count = sources.count
    @total_pages = (@total_count / @per_page.to_f).ceil
    @content_sources = sources.offset((@page - 1) * @per_page).limit(@per_page)

    # Stats for the header
    @stats = {
      total: ContentSource.count,
      by_type: ContentSource.group(:source_type).count,
      total_chunks: ContentChunk.count,
      embedded: ContentSource.embedded.count
    }
  end

  def show
    @content_source = ContentSource.includes(:content_chunks).find(params[:id])
  end

  def destroy
    @content_source = ContentSource.find(params[:id])
    @content_source.destroy
    redirect_to admin_content_sources_path, notice: "Content source deleted successfully."
  end

  def sync_blog_posts
    results = BlogPostRagService.sync_all
    redirect_to admin_content_sources_path,
      notice: "Blog posts synced: #{results[:synced]} new, #{results[:skipped]} skipped, #{results[:failed]} failed"
  end

  def rescore
    @content_source = ContentSource.find(params[:id])

    begin
      result = AffinityScoreAgent.new(@content_source).score!
      redirect_to admin_content_source_path(@content_source),
        notice: "Content rescored: #{result[:score]}"
    rescue => e
      redirect_to admin_content_source_path(@content_source),
        alert: "Failed to rescore: #{e.message}"
    end
  end
end
