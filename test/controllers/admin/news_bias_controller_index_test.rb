require "test_helper"

class Admin::NewsBiasControllerIndexTest < ActionDispatch::IntegrationTest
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
  # INDEX
  # ─────────────────────────────────────────────────────────

  test "index renders stat cards" do
    get admin_news_bias_path
    assert_response :success
    assert_select ".stat-card", minimum: 7
    assert_select ".stat-label", text: "Analyzed"
    assert_select ".stat-label", text: "Avg Bias"
    assert_select ".stat-label", text: "Avg Quality"
    assert_select ".stat-label", text: "Unanalyzed"
    assert_select ".stat-label", text: "Pending"
    assert_select ".stat-label", text: "Failed"
    assert_select ".stat-label", text: "Unworthy"
  end

  test "index renders publications table" do
    get admin_news_bias_path
    assert_response :success
    assert_select "h2", text: "Publications"
    assert_select "th", text: "Publication"
    assert_select "th", text: "Articles"
    assert_select "th", text: "Analyzed"
    assert_select "th", text: "Remaining"
  end

  test "index renders recent analyses table with content" do
    get admin_news_bias_path
    assert_response :success
    assert_select "h2", text: "Recent Analyses"
    assert_select "th", text: "Article"
    assert_select "th", text: "Bias"
    assert_select "th", text: "Quality"
    assert_select "th", text: "Issues"
  end

  test "index renders bias distribution when analyses exist" do
    get admin_news_bias_path
    assert_response :success
    assert_select "h2", text: "Bias Distribution"
    assert_select ".dist-bar"
  end

  test "index includes blog_post publications" do
    # Create analysis for the blog post so it appears in publication stats
    blog_source = content_sources(:garryslist_housing_post)
    analysis = ArticleAnalysis.create!(
      content_source: blog_source,
      status: "completed",
      bias_score: 5,
      quality_score: 85
    )

    get admin_news_bias_path
    assert_response :success
    assert_match "Garry&#39;s List", response.body
  ensure
    analysis&.destroy
  end

  test "index renders recently processed sidebar" do
    get admin_news_bias_path
    assert_response :success
    assert_select "h2", text: "Recently Processed"
  end

  test "index renders analyze all button" do
    get admin_news_bias_path
    assert_response :success
    assert_match "Analyze All Unanalyzed", response.body
  end
end
