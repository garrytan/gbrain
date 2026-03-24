require "test_helper"

class Admin::NewsBiasControllerShowTest < ActionDispatch::IntegrationTest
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
  # SHOW — completed analysis with full data
  # ─────────────────────────────────────────────────────────

  test "show renders bias and quality score cards" do
    get admin_news_bias_show_path(@analysis)
    assert_response :success
    assert_select "h2", text: "Bias Score"
    assert_select "h2", text: "Quality Score"
    assert_select ".bias-spectrum"
  end

  test "show renders bias reasoning" do
    get admin_news_bias_show_path(@analysis)
    assert_response :success
    assert_select "h2", text: "Bias Reasoning"
    assert_match @analysis.bias_reasoning, response.body
  end

  test "show renders key concerns" do
    get admin_news_bias_show_path(@analysis)
    assert_response :success
    assert_select "h2", text: "Key Concerns"
    assert_select ".concern-tag", minimum: 1
  end

  test "show renders loaded language with alternatives" do
    get admin_news_bias_show_path(@analysis)
    assert_response :success
    assert_select "h2", text: /Loaded Language/
  end

  test "show renders sourcing analysis with quoted sources" do
    get admin_news_bias_show_path(@analysis)
    assert_response :success
    assert_select "h2", text: /Sourcing Analysis/
    assert_match "SF Planning", response.body
  end

  test "show renders framing analysis" do
    get admin_news_bias_show_path(@analysis)
    assert_response :success
    assert_select "h2", text: "Framing Analysis"
  end

  test "show renders metadata section" do
    get admin_news_bias_show_path(@analysis)
    assert_response :success
    assert_select "h2", text: "Analysis Metadata"
    assert_match "haiku+sonnet", response.body
  end

  test "show renders breadcrumb with publication" do
    get admin_news_bias_show_path(@analysis)
    assert_response :success
    assert_select "a", text: "News Bias"
    assert_select "a", text: @analysis.publication.name
  end

  test "show renders article type badge" do
    get admin_news_bias_show_path(@analysis)
    assert_response :success
    assert_select ".badge", text: @analysis.article_type
  end

  test "show renders view original link" do
    get admin_news_bias_show_path(@analysis)
    assert_response :success
    source_url = @analysis.content_source.source_url
    if source_url.present?
      assert_select "a[href='#{source_url}']"
    end
  end

  # ─────────────────────────────────────────────────────────
  # SHOW — analysis with fallacies and one-sided sourcing
  # ─────────────────────────────────────────────────────────

  test "show renders logical fallacies with chips" do
    get admin_news_bias_show_path(@opposition)
    assert_response :success
    assert_select "h2", text: /Logical Fallacies/
    assert_select ".fallacy-chip", minimum: 1
  end

  test "show renders one-sided sourcing badge" do
    get admin_news_bias_show_path(@opposition)
    assert_response :success
    assert_select ".badge", text: "One-Sided"
  end

  test "show renders unsubstantiated claims" do
    get admin_news_bias_show_path(@opposition)
    assert_response :success
    assert_select "h2", text: /Unsubstantiated Claims/
  end

  test "show renders missing perspectives" do
    get admin_news_bias_show_path(@opposition)
    assert_response :success
    assert_match "housing advocates", response.body
  end

  test "show renders analysis without publication breadcrumb" do
    get admin_news_bias_show_path(@opposition)
    assert_response :success
    assert_select "a", text: "News Bias"
  end

  # ─────────────────────────────────────────────────────────
  # SHOW — pending analysis (nil scores, empty data)
  # ─────────────────────────────────────────────────────────

  test "show renders pending analysis without crashing on nil scores" do
    get admin_news_bias_show_path(@pending)
    assert_response :success
    assert_select "h2", text: "Bias Score"
    assert_select "h2", text: "Quality Score"
    assert_match "N/A", response.body
  end

  test "show skips empty sections for pending analysis" do
    get admin_news_bias_show_path(@pending)
    assert_response :success
    assert_select "h2", text: /Logical Fallacies/, count: 0
    assert_select "h2", text: /Loaded Language/, count: 0
    assert_select "h2", text: /Unsubstantiated Claims/, count: 0
    assert_select "h2", text: /Sourcing Analysis/, count: 0
    assert_select "h2", text: "Framing Analysis", count: 0
    assert_select "h2", text: "Key Concerns", count: 0
    assert_select "h2", text: "Bias Reasoning", count: 0
  end

  # ─────────────────────────────────────────────────────────
  # SHOW — failed analysis
  # ─────────────────────────────────────────────────────────

  test "show renders failed analysis with error" do
    get admin_news_bias_show_path(@failed)
    assert_response :success
    assert_match "rate limited", response.body
    assert_select ".badge", text: "failed"
  end

  # ─────────────────────────────────────────────────────────
  # SHOW — unworthy analysis
  # ─────────────────────────────────────────────────────────

  test "show renders unworthy analysis with error" do
    get admin_news_bias_show_path(@unworthy)
    assert_response :success
    assert_match "Content too short", response.body
    assert_select ".badge", text: "unworthy"
  end
end
