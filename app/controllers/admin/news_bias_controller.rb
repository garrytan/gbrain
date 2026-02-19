class Admin::NewsBiasController < Admin::BaseController
  # GET /admin/news_bias
  def index
    @stats = compute_global_stats
    @bias_distribution = ArticleAnalysis.bias_distribution
    @publication_stats = ArticleAnalysis.publication_stats.to_a
    @all_publications = Publication
      .joins("INNER JOIN content_sources ON content_sources.publication_id = publications.id AND content_sources.source_type IN ('article', 'blog_post')")
      .joins("LEFT JOIN article_analyses ON article_analyses.content_source_id = content_sources.id")
      .select("publications.*",
        "COUNT(DISTINCT content_sources.id) as article_count",
        "COUNT(DISTINCT article_analyses.id) as analyzed_count")
      .group("publications.id")
      .order(Arel.sql("COUNT(DISTINCT article_analyses.id) DESC, COUNT(DISTINCT content_sources.id) DESC"))
    @pagy, @recent_analyses = pagy(
      ArticleAnalysis.completed.recent.includes(:content_source, :publication),
      limit: 25
    )
    @recent_processed = ArticleAnalysis.completed.recent
      .includes(:content_source, :publication).limit(20)
  end

  # GET /admin/news_bias/:id
  def show
    @analysis = ArticleAnalysis.includes(:content_source, :publication).find(params[:id])
    @violation_scores = @analysis.violation_scores.presence || {}
    @figure_sentiments = @analysis.figure_sentiments.presence || []
    @topic_tags = @analysis.topic_tags.presence || []
    @implied_beliefs = @analysis.implied_beliefs.presence || []
    @bias_sub_scores = @analysis.bias_sub_scores.presence || {}
    @quality_sub_scores = @analysis.quality_sub_scores.presence || {}
    @commentary_violation_scores = @analysis.commentary_violation_scores.presence || {}
    @commentary_quality_sub_scores = @analysis.commentary_quality_sub_scores.presence || {}
  end

  # GET /admin/news_bias/article/:id (content_source_id)
  def article
    @source = ContentSource.find(params[:id])
    @publication = @source.publication
    @analysis = @source.article_analysis
    @content = @source.ai_readable_content
  end

  # GET /admin/news_bias/publication/:id
  def publication
    @publication = Publication.find(params[:id])

    # All aggregation computed by service (single pluck + named keys)
    analytics = PublicationAnalyticsService.new(@publication).compute_all
    @stats = analytics[:stats]
    @figure_rankings = analytics[:figure_rankings]
    @topic_distribution = analytics[:topic_distribution]
    @violation_fingerprint = analytics[:violation_fingerprint]
    @quality_distribution = analytics[:quality_distribution]
    @egregious_articles = analytics[:egregious_articles]
    @writer_stats = analytics[:writer_stats]
    @writer_rankings = analytics[:writer_rankings]
    @writer_profiles = analytics[:writer_profiles]
    @commentary_stats = analytics[:commentary_stats]
    @dual_scan_stats = analytics[:dual_scan_stats]

    # Top entities mentioned in this publication's articles
    @top_entities = Entity
      .joins(article_entity_mentions: :article_analysis)
      .where(article_analyses: { publication_id: @publication.id, status: "completed" })
      .group("entities.id")
      .select("entities.*", "COUNT(article_entity_mentions.id) as mention_count")
      .order(Arel.sql("COUNT(article_entity_mentions.id) DESC"))
      .limit(15)

    @insight = PublicationInsight.find_by(publication: @publication)

    # Articles table (pagination stays in controller)
    scope = @publication.content_sources.articles
      .left_joins(:article_analysis)
      .select("content_sources.*",
        "article_analyses.id as analysis_id",
        "article_analyses.status as analysis_status",
        "article_analyses.bias_score",
        "article_analyses.quality_score",
        "article_analyses.commentary_quality_score",
        "article_analyses.article_type",
        "article_analyses.logical_fallacies",
        "article_analyses.loaded_language",
        "article_analyses.unsubstantiated_claims")
    scope = scope.where("article_analyses.status != 'unworthy' OR article_analyses.status IS NULL") unless params[:show_unworthy]
    @pagy, @articles = pagy(
      scope.order(Arel.sql("CASE WHEN article_analyses.status = 'completed' THEN 0 WHEN article_analyses.status IS NOT NULL THEN 1 ELSE 2 END, content_sources.created_at DESC")),
      limit: 50
    )
  end

  # GET /admin/news_bias/writers?author=Name
  def writer
    @author = params[:author]
    redirect_to admin_news_bias_path, alert: "Author required" and return if @author.blank?

    @analyses_scope = ArticleAnalysis.completed.by_author(@author).includes(:content_source, :publication)
    @stats = compute_writer_stats(@analyses_scope)
    @common_fallacies = compute_common_fallacies(@analyses_scope)

    # v2: Writer profile via WriterProfileService
    @writer_record = Writer.find_by(canonical_name: Writer.canonicalize(@author))
    if @writer_record
      @profile = WriterProfileService.new(@writer_record).compute
    else
      @profile = nil
    end

    @pagy, @analyses = pagy(@analyses_scope.recent, limit: 25)
  end

  # POST /admin/news_bias/analyze_article
  def analyze_article
    source = ContentSource.find(params[:content_source_id])
    ArticleBiasAnalysisJob.perform_later(source.id)
    redirect_back fallback_location: admin_news_bias_path,
                  notice: "Analysis queued for \"#{source.title&.truncate(40)}\"."
  end

  # POST /admin/news_bias/publication/:id/analyze
  def analyze_publication
    publication = Publication.find(params[:id])
    sources = unanalyzed_sources(publication.content_sources.articles)
    count = 0
    sources.find_each do |source|
      BulkJob.perform_later("ArticleBiasAnalysisJob", source.id)
      count += 1
    end
    redirect_to admin_news_bias_publication_path(publication),
                notice: "#{count} articles queued for analysis."
  end

  # POST /admin/news_bias/analyze_all
  def analyze_all
    sources = unanalyzed_sources(ContentSource.articles)
    count = 0
    sources.find_each do |source|
      BulkJob.perform_later("ArticleBiasAnalysisJob", source.id)
      count += 1
    end
    redirect_to admin_news_bias_path,
                notice: "#{count} articles queued for analysis."
  end

  # POST /admin/news_bias/publication/:id/regenerate_insight
  def regenerate_insight
    publication = Publication.find(params[:id])
    insight = PublicationInsight.find_or_initialize_by(publication: publication)
    insight.update!(status: "pending")
    BulkJob.perform_later("PublicationInsightJob", publication.id)
    redirect_to admin_news_bias_publication_path(publication),
                notice: "Insight generation queued."
  end

  # ─────────────────────────────────────────────────────────
  # Analyze URL widget
  #
  # POST /analyze_url
  #      │
  #      ▼ (ALL responses are turbo_stream)
  #      ├── known pub → fetch_and_queue_analysis → :success
  #      ├── unknown pub → :modal (pre-filled create form)
  #      └── error → :error (restore form)
  #
  # POST /create_and_analyze (from modal)
  #      │
  #      ▼ Publication.create! → fetch_and_queue_analysis → :success
  # ─────────────────────────────────────────────────────────

  # POST /admin/news_bias/analyze_url
  def analyze_url
    url = params[:url]&.strip
    unless url.present? && url.match?(%r{\Ahttps?://}i)
      @result = :error
      @error_message = "Please enter a valid URL."
      return render_analyze_stream
    end

    publication = Publication.find_by_domain(url)

    if publication
      source = fetch_and_queue_analysis(url, publication)
      @result = :success
      @success_message = "Queued \"#{source.title&.truncate(40) || url.truncate(40)}\" (#{publication.name})."
    else
      uri = URI.parse(url)
      domain = uri.host&.sub(/\Awww\./, "")
      @result = :modal
      @modal_data = {
        url: url,
        name: domain&.titleize || "New Publication",
        root_url: "#{uri.scheme}://#{uri.host}",
        source_type: "article"
      }
    end
    render_analyze_stream
  rescue => e
    @result = :error
    @error_message = e.message.truncate(100)
    render_analyze_stream
  end

  # POST /admin/news_bias/create_and_analyze
  def create_and_analyze
    url = params[:url]&.strip
    slug = params[:publication_name].parameterize
    slug = "#{slug}-#{SecureRandom.hex(4)}" if Publication.exists?(slug: slug)

    publication = Publication.create!(
      name: params[:publication_name],
      slug: slug,
      root_url: params[:root_url],
      source_type: params[:source_type] || "article",
      active: params[:active] == "1"
    )

    fetch_and_queue_analysis(url, publication)
    @result = :success
    @success_message = "Created \"#{publication.name}\" and queued analysis."
    render_analyze_stream
  rescue => e
    @result = :error
    @error_message = e.message.truncate(100)
    render_analyze_stream
  end

  private

  def fetch_and_queue_analysis(url, publication)
    source = ContentSource.find_by_url(url) || UrlContentFetcher.fetch(url)
    source.update_column(:publication_id, publication.id) if source.publication_id.nil?
    ArticleBiasAnalysisJob.perform_later(source.id)
    source
  end

  def render_analyze_stream
    respond_to do |format|
      format.turbo_stream { render "analyze_url" }
      format.html { redirect_to admin_news_bias_path, alert: @error_message || @success_message }
    end
  end

  def compute_global_stats
    completed = ArticleAnalysis.completed
    {
      total_analyzed: completed.count,
      avg_bias: completed.average(:bias_score)&.round || 0,
      avg_quality: completed.average(:quality_score)&.round || 0,
      pending_count: ArticleAnalysis.where(status: "pending").count,
      failed_count: ArticleAnalysis.where(status: "failed").count,
      unworthy_count: ArticleAnalysis.where(status: "unworthy").count,
      unanalyzed_count: ContentSource.articles
                          .where.not(id: ArticleAnalysis.select(:content_source_id)).count
    }
  end

  def compute_writer_stats(scope)
    {
      total_articles: scope.count,
      avg_bias: scope.average(:bias_score)&.round || 0,
      avg_quality: scope.average(:quality_score)&.round || 0,
      publications: scope.joins(:publication).distinct.pluck("publications.name")
    }
  end

  def compute_common_fallacies(scope)
    scope.where.not(logical_fallacies: [])
         .pluck(:logical_fallacies)
         .flatten
         .group_by { |f| f["type"] }
         .transform_values(&:count)
         .sort_by { |_, count| -count }
         .first(5)
         .to_h
  end

  # Sources that need analysis: no record OR non-completed status
  def unanalyzed_sources(scope)
    completed_ids = ArticleAnalysis.where(status: "completed").select(:content_source_id)
    scope.where.not(id: completed_ids)
  end
end
