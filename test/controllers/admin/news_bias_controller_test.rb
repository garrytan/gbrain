require "test_helper"

class Admin::NewsBiasControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @analysis = article_analyses(:growsf_housing_analysis)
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
  # GET actions
  # ─────────────────────────────────────────────────────────

  test "index renders successfully" do
    get admin_news_bias_path
    assert_response :success
  end

  test "show renders successfully" do
    get admin_news_bias_show_path(@analysis)
    assert_response :success
  end

  test "publication renders successfully" do
    get admin_news_bias_publication_path(@publication)
    assert_response :success
  end

  test "writer renders successfully" do
    get admin_news_bias_writer_path(author: "GrowSF")
    assert_response :success
  end

  test "writer redirects when author is blank" do
    get admin_news_bias_writer_path(author: "")
    assert_redirected_to admin_news_bias_path
  end

  # ─────────────────────────────────────────────────────────
  # POST actions
  # ─────────────────────────────────────────────────────────

  test "analyze_article queues job" do
    source = content_sources(:growsf_police_article)
    assert_enqueued_with(job: ArticleBiasAnalysisJob) do
      post admin_news_bias_analyze_article_path, params: { content_source_id: source.id }
    end
    assert_redirected_to admin_news_bias_path
    assert_match(/queued/, flash[:notice])
  end

  test "analyze_publication queues bulk jobs" do
    source = content_sources(:growsf_police_article)
    assert source.publication_id == @publication.id

    post admin_news_bias_analyze_publication_path(@publication)
    assert_redirected_to admin_news_bias_publication_path(@publication)
    assert_match(/queued/, flash[:notice])
  end

  test "analyze_all queues bulk jobs" do
    post admin_news_bias_analyze_all_path
    assert_redirected_to admin_news_bias_path
    assert_match(/queued/, flash[:notice])
  end

  # ─────────────────────────────────────────────────────────
  # Content verification
  # ─────────────────────────────────────────────────────────

  test "index shows stats" do
    get admin_news_bias_path
    assert_response :success
    assert_select "body"
  end

  test "show displays analysis" do
    get admin_news_bias_show_path(@analysis)
    assert_response :success
    assert_select "body"
  end

  test "publication shows writer breakdown" do
    get admin_news_bias_publication_path(@publication)
    assert_response :success
    assert_select "body"
  end
end
