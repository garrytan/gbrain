class Admin::NewsBiasController < Admin::BaseController
  # GET /admin/news_bias
  def index
    @stats = compute_global_stats
    @bias_distribution = ArticleAnalysis.bias_distribution
    @publication_stats = ArticleAnalysis.publication_stats.to_a
    @all_publications = Publication
      .joins("INNER JOIN content_sources ON content_sources.publication_id = publications.id AND content_sources.source_type = 'article'")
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
  end

  # GET /admin/news_bias/article/:id (content_source_id)
  def article
    @source = ContentSource.find(params[:id])
    @publication = @source.publication
    @analysis = @source.article_analysis
    @content = @source.clean_content.presence || @source.raw_content.presence
  end

  # GET /admin/news_bias/publication/:id
  def publication
    @publication = Publication.find(params[:id])
    @stats = compute_publication_stats(@publication)
    raw_writer_stats = ArticleAnalysis.writer_stats(@publication.id).to_a
    @writer_stats = split_writer_stats(raw_writer_stats)

    # v2: Build writer profiles for overlay spider chart (top 5 writers by article count)
    @writer_profiles = @writer_stats.first(5).filter_map do |ws|
      writer = Writer.find_by(canonical_name: Writer.canonicalize(ws.author))
      next unless writer
      profile = WriterProfileService.new(writer, publication: @publication).compute
      next if profile[:article_count] < 3
      { name: ws.author, profile: profile }
    end

    scope = @publication.content_sources.articles
      .left_joins(:article_analysis)
      .select("content_sources.*",
        "article_analyses.id as analysis_id",
        "article_analyses.status as analysis_status",
        "article_analyses.bias_score",
        "article_analyses.quality_score",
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
    sources = publication.content_sources.articles
                .where.not(id: ArticleAnalysis.select(:content_source_id))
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
    sources = ContentSource.articles
                .where.not(id: ArticleAnalysis.select(:content_source_id))
    count = 0
    sources.find_each do |source|
      BulkJob.perform_later("ArticleBiasAnalysisJob", source.id)
      count += 1
    end
    redirect_to admin_news_bias_path,
                notice: "#{count} articles queued for analysis."
  end

  private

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

  def compute_publication_stats(publication)
    analyses = ArticleAnalysis.completed.by_publication(publication.id)
    {
      total_analyzed: analyses.count,
      avg_bias: analyses.average(:bias_score)&.round || 0,
      avg_quality: analyses.average(:quality_score)&.round || 0,
      total_articles: publication.content_sources.articles.count,
      unworthy_count: ArticleAnalysis.where(publication_id: publication.id, status: "unworthy").count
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

  # Splits combo author rows ("Joe Eskenazi, Lydia Chávez") into individual
  # writer entries, merging article counts and averaging bias scores.
  def split_writer_stats(stats)
    individual = Hash.new { |h, k| h[k] = { article_count: 0, bias_scores: [] } }

    stats.each do |ws|
      names = Writer.split_author_string(ws.author)
      names = [ws.author] if names.empty?

      names.each do |name|
        canonical = Writer.canonicalize(name)
        individual[canonical][:name] ||= name
        individual[canonical][:article_count] += ws.article_count.to_i
        individual[canonical][:bias_scores] << ws.avg_bias.to_f
      end
    end

    individual.values.map do |data|
      OpenStruct.new(
        author: data[:name],
        article_count: data[:article_count],
        avg_bias: (data[:bias_scores].sum / data[:bias_scores].size).round
      )
    end.sort_by(&:avg_bias)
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
end
