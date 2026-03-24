require "test_helper"

class Admin::NewsBiasControllerPagesTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @analysis = article_analyses(:growsf_housing_analysis)
    @opposition = article_analyses(:opposition_analysis)
    @pending = article_analyses(:pending_analysis)
    @failed = article_analyses(:failed_analysis)
    @unworthy = article_analyses(:unworthy_analysis)
    @publication = publications(:growsf_pub)
    sign_in_as @admin
  end

  # ─────────────────────────────────────────────────────────
  # Auth
  # ─────────────────────────────────────────────────────────

  test "requires admin" do
    sign_out
    sign_in_as users(:regular_user)
    get admin_news_bias_path
    assert_redirected_to root_path
  end

  # ─────────────────────────────────────────────────────────
  # PUBLICATION
  # ─────────────────────────────────────────────────────────

  test "publication renders stat cards with spectrum" do
    get admin_news_bias_publication_path(@publication)
    assert_response :success
    assert_select ".stat-card", minimum: 4
    assert_select ".stat-label", text: "Analyzed"
    assert_select ".stat-label", text: "Avg Bias"
    assert_select ".stat-label", text: "Avg Quality"
    assert_select ".stat-label", text: "Writers"
    assert_select ".bias-spectrum"
  end

  test "publication renders writer breakdown with bias badges" do
    get admin_news_bias_publication_path(@publication)
    assert_response :success
    assert_select "h2", text: "All Writers"
    assert_select ".writer-row", minimum: 1
    assert_select ".badge", minimum: 1
  end

  test "publication renders articles table" do
    get admin_news_bias_publication_path(@publication)
    assert_response :success
    assert_select "h2", text: /Articles/
    assert_select "th", text: "Author"
    assert_select "th", text: "Bias"
  end

  test "publication renders breadcrumb" do
    get admin_news_bias_publication_path(@publication)
    assert_response :success
    assert_select "a", text: "News Bias"
    assert_select "h1", text: @publication.name
  end

  test "publication renders analyze button" do
    get admin_news_bias_publication_path(@publication)
    assert_response :success
    assert_match "Analyze Unanalyzed", response.body
  end

  test "publication renders new analytics sections" do
    get admin_news_bias_publication_path(@publication)
    assert_response :success
    # Stat cards should include one-sided sourcing
    assert_select ".stat-label", text: "One-Sided"
    # AI Observations section should render (even if not generated)
    assert_match "AI Observations", response.body
    # Quality distribution section
    assert_match "Quality Distribution", response.body
  end

  test "publication renders with zero analyzed articles" do
    # Use a publication with no analyses
    pub = publications(:inactive_pub)
    get admin_news_bias_publication_path(pub)
    assert_response :success
    assert_select ".stat-card", minimum: 4
    # Should not crash even with empty data
    assert_select "h1", text: pub.name
  end

  # ─────────────────────────────────────────────────────────
  # ARTICLE
  # ─────────────────────────────────────────────────────────

  test "article renders for analyzed content source" do
    source = @analysis.content_source
    get admin_news_bias_article_path(source)
    assert_response :success
    assert_select "h1", text: source.title
    assert_select "h2", text: "Bias Score"
    assert_select "h2", text: "Article Content"
  end

  test "article renders for unanalyzed content source" do
    source = content_sources(:growsf_article)
    source.article_analysis&.destroy
    get admin_news_bias_article_path(source)
    assert_response :success
    assert_select "h1", text: source.title
    assert_match "not been analyzed yet", response.body
    assert_match "Analyze Now", response.body
  end

  test "article renders breadcrumb with publication" do
    source = @analysis.content_source
    get admin_news_bias_article_path(source)
    assert_response :success
    assert_select "a", text: "News Bias"
    assert_select "a", text: @analysis.publication.name
  end

  test "article shows article metadata" do
    source = @analysis.content_source
    get admin_news_bias_article_path(source)
    assert_response :success
    assert_match "Article Metadata", response.body
    assert_match source.source_type.titleize, response.body
  end

  test "article renders blog_post content via ai_readable_content" do
    source = content_sources(:garryslist_housing_post)
    source.update_columns(raw_content: "Blog post full content about housing policy. " * 10)
    get admin_news_bias_article_path(source)
    assert_response :success
    assert_select "h1", text: source.title
    assert_match "Blog post full content", response.body
  end

  # ─────────────────────────────────────────────────────────
  # WRITER
  # ─────────────────────────────────────────────────────────

  test "writer renders stat cards" do
    get admin_news_bias_writer_path(author: "GrowSF")
    assert_response :success
    assert_select ".stat-card", minimum: 4
    assert_select ".stat-label", text: "Articles"
    assert_select ".stat-label", text: "Avg Bias"
    assert_select ".stat-label", text: "Avg Quality"
    assert_select ".stat-label", text: "Publications"
  end

  test "writer renders articles with publication links" do
    get admin_news_bias_writer_path(author: "GrowSF")
    assert_response :success
    assert_select "th", text: "Article"
    assert_select "th", text: "Publication"
  end

  test "writer renders breadcrumb with author name" do
    get admin_news_bias_writer_path(author: "GrowSF")
    assert_response :success
    assert_select "a", text: "News Bias"
    assert_select "h1", text: "GrowSF"
  end

  test "writer redirects when author is blank" do
    get admin_news_bias_writer_path(author: "")
    assert_redirected_to admin_news_bias_path
  end

  test "writer renders empty state for unknown author" do
    get admin_news_bias_writer_path(author: "NonexistentAuthor999")
    assert_response :success
    assert_select ".empty-state", text: /No analyses found/
  end

  test "writer renders bias spectrum in stats" do
    get admin_news_bias_writer_path(author: "GrowSF")
    assert_response :success
    assert_select ".bias-spectrum"
  end

  # ─────────────────────────────────────────────────────────
  # POST actions
  # ─────────────────────────────────────────────────────────

  test "analyze_article queues job and redirects" do
    source = content_sources(:growsf_police_article)
    assert_enqueued_with(job: ArticleBiasAnalysisJob) do
      post admin_news_bias_analyze_article_path, params: { content_source_id: source.id }
    end
    assert_redirected_to admin_news_bias_path
    assert_match(/queued/, flash[:notice])
  end

  test "analyze_publication queues bulk jobs and redirects to publication" do
    post admin_news_bias_analyze_publication_path(@publication)
    assert_redirected_to admin_news_bias_publication_path(@publication)
    assert_match(/queued/, flash[:notice])
  end

  test "analyze_all queues bulk jobs and redirects to index" do
    post admin_news_bias_analyze_all_path
    assert_redirected_to admin_news_bias_path
    assert_match(/queued/, flash[:notice])
  end

  # ─────────────────────────────────────────────────────────
  # REGENERATE INSIGHT
  # ─────────────────────────────────────────────────────────

  test "regenerate_insight creates insight and enqueues job" do
    # Stub SolidQueue to avoid transaction poisoning from UniqueEnqueue
    # UniqueEnqueue chains: .where(class_name:..., finished_at:nil).where("arguments LIKE ?",...)
    mock_relation = mock("relation")
    mock_relation.stubs(:where).returns(mock_relation)
    mock_relation.stubs(:exists?).returns(false)
    SolidQueue::Job.stubs(:where).returns(mock_relation)

    assert_enqueued_with(job: BulkJob) do
      post admin_news_bias_regenerate_insight_path(@publication)
    end
    assert_redirected_to admin_news_bias_publication_path(@publication)
    assert_match(/queued/, flash[:notice])

    insight = PublicationInsight.find_by(publication: @publication)
    assert_not_nil insight
    assert_equal "pending", insight.status
  end

  # ─────────────────────────────────────────────────────────
  # ANALYZE URL (turbo_stream)
  # ─────────────────────────────────────────────────────────

  test "analyze_url with known pub queues job and returns success turbo_stream" do
    pub = publications(:sf_standard)
    url = "https://sfstandard.com/2026/02/19/test-article"

    mock_source = ContentSource.new(id: 999, title: "Test Article", publication: pub)
    mock_source.stubs(:publication_id).returns(pub.id)
    ContentSource.stubs(:find_by_url).returns(nil)
    UrlContentFetcher.stubs(:fetch).returns(mock_source)
    mock_source.stubs(:update_column)
    ArticleBiasAnalysisJob.stubs(:perform_later)

    post admin_news_bias_analyze_url_path, params: { url: url }, as: :turbo_stream
    assert_response :success
    assert_match "Queued", response.body
    assert_match pub.name, response.body
  end

  test "analyze_url with known pub and existing source skips fetch" do
    pub = publications(:sf_standard)
    source = content_sources(:news_article)
    url = source.source_url

    ContentSource.stubs(:find_by_url).returns(source)
    UrlContentFetcher.expects(:fetch).never
    ArticleBiasAnalysisJob.stubs(:perform_later)

    post admin_news_bias_analyze_url_path, params: { url: url }, as: :turbo_stream
    assert_response :success
    assert_match "Queued", response.body
  end

  test "analyze_url with known pub and fetch failure returns error turbo_stream" do
    pub = publications(:sf_standard)
    url = "https://sfstandard.com/2026/02/19/broken-article"

    ContentSource.stubs(:find_by_url).returns(nil)
    UrlContentFetcher.stubs(:fetch).raises(StandardError.new("Connection timed out"))

    post admin_news_bias_analyze_url_path, params: { url: url }, as: :turbo_stream
    assert_response :success
    assert_match "Connection timed out", response.body
  end

  test "analyze_url with unknown domain returns modal turbo_stream" do
    url = "https://unknown-news-site.com/article/test"

    post admin_news_bias_analyze_url_path, params: { url: url }, as: :turbo_stream
    assert_response :success
    assert_match "create-pub-dialog", response.body
    assert_match "New Publication", response.body
    assert_match "unknown-news-site.com", response.body
  end

  test "analyze_url with blank URL returns error turbo_stream" do
    post admin_news_bias_analyze_url_path, params: { url: "" }, as: :turbo_stream
    assert_response :success
    assert_match "valid URL", response.body
  end

  test "analyze_url with invalid URL returns error turbo_stream" do
    post admin_news_bias_analyze_url_path, params: { url: "not-a-url" }, as: :turbo_stream
    assert_response :success
    assert_match "valid URL", response.body
  end

  test "create_and_analyze creates publication and queues job" do
    mock_source = ContentSource.new(id: 999, title: "New Article")
    ContentSource.stubs(:find_by_url).returns(nil)
    UrlContentFetcher.stubs(:fetch).returns(mock_source)
    mock_source.stubs(:publication_id).returns(nil)
    mock_source.stubs(:update_column)
    ArticleBiasAnalysisJob.stubs(:perform_later)

    assert_difference "Publication.count", 1 do
      post admin_news_bias_create_and_analyze_path, params: {
        url: "https://newsite.com/article/1",
        publication_name: "New Site",
        root_url: "https://newsite.com",
        source_type: "article",
        active: "0"
      }, as: :turbo_stream
    end
    assert_response :success
    assert_match "Created", response.body

    pub = Publication.find_by(name: "New Site")
    assert_not_nil pub
    assert_equal "new-site", pub.slug
    assert_not pub.active?
  end

  test "create_and_analyze with duplicate slug appends random suffix" do
    # Pre-create a publication with slug "sf-standard" (already exists in fixtures)
    mock_source = ContentSource.new(id: 999, title: "Another Article")
    ContentSource.stubs(:find_by_url).returns(nil)
    UrlContentFetcher.stubs(:fetch).returns(mock_source)
    mock_source.stubs(:publication_id).returns(nil)
    mock_source.stubs(:update_column)
    ArticleBiasAnalysisJob.stubs(:perform_later)

    assert_difference "Publication.count", 1 do
      post admin_news_bias_create_and_analyze_path, params: {
        url: "https://sfstandard2.com/article/1",
        publication_name: "SF Standard",
        root_url: "https://sfstandard2.com",
        source_type: "article"
      }, as: :turbo_stream
    end
    assert_response :success

    new_pub = Publication.where(name: "SF Standard").order(created_at: :desc).first
    assert_match(/\Asf-standard-[0-9a-f]{8}\z/, new_pub.slug)
  end

  test "create_and_analyze with fetch failure creates pub but shows error" do
    ContentSource.stubs(:find_by_url).returns(nil)
    UrlContentFetcher.stubs(:fetch).raises(StandardError.new("Fetch failed"))

    # Publication still gets created before the fetch
    assert_difference "Publication.count", 1 do
      post admin_news_bias_create_and_analyze_path, params: {
        url: "https://broken-site.com/article/1",
        publication_name: "Broken Site",
        root_url: "https://broken-site.com",
        source_type: "article"
      }, as: :turbo_stream
    end
    assert_response :success
    assert_match "Fetch failed", response.body
  end
end
