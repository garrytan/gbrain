require "test_helper"

class Admin::NewsBiasFiguresControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @garry = figures(:garry_tan)
    @breed = figures(:london_breed)
    @newsom = figures(:gavin_newsom)
    sign_in_as @admin
  end

  # ─────────────────────────────────────────────────────────
  # Auth
  # ─────────────────────────────────────────────────────────

  test "requires admin" do
    sign_out
    sign_in_as users(:regular_user)
    get admin_news_bias_figures_path
    assert_redirected_to root_path
  end

  # ─────────────────────────────────────────────────────────
  # INDEX
  # ─────────────────────────────────────────────────────────

  test "index renders successfully" do
    get admin_news_bias_figures_path
    assert_response :success
    assert_select "h1", text: "People"
  end

  test "index shows total figures count" do
    get admin_news_bias_figures_path
    assert_response :success
    assert_match(/\d+ people tracked/, response.body)
  end

  test "index renders table with figure columns" do
    get admin_news_bias_figures_path
    assert_response :success
    assert_select "th", text: "Name"
    assert_select "th", text: "Mentions"
    assert_select "th", text: "Sentiment"
    assert_select "th", text: "Intensity"
  end

  test "index shows figure links" do
    get admin_news_bias_figures_path
    assert_response :success
    assert_select "a.link", minimum: 1
  end

  test "index search filters results" do
    get admin_news_bias_figures_path, params: { q: "Garry" }
    assert_response :success
    assert_match "Garry Tan", response.body
  end

  test "index search empty result shows message" do
    get admin_news_bias_figures_path, params: { q: "zzzznonexistent" }
    assert_response :success
    assert_select ".empty-state", text: /No people found matching/
  end

  test "index renders breadcrumb" do
    get admin_news_bias_figures_path
    assert_response :success
    assert_select "a", text: "News Bias"
  end

  # ─────────────────────────────────────────────────────────
  # SHOW
  # ─────────────────────────────────────────────────────────

  test "show renders figure detail" do
    get admin_news_bias_figures_show_path(@garry)
    assert_response :success
    assert_select "h1", text: "Garry Tan"
  end

  test "show renders stat cards" do
    get admin_news_bias_figures_show_path(@garry)
    assert_response :success
    assert_select ".stat-card", minimum: 4
    assert_select ".stat-label", text: "Mentions"
    assert_select ".stat-label", text: "Positive"
    assert_select ".stat-label", text: "Negative"
    assert_select ".stat-label", text: "Publications"
  end

  test "show renders sentiment distribution" do
    get admin_news_bias_figures_show_path(@garry)
    assert_response :success
    assert_select ".dist-bar"
  end

  test "show renders publication breakdown" do
    get admin_news_bias_figures_show_path(@breed)
    assert_response :success
    assert_select "h2", text: "Sentiment by Publication"
  end

  test "show renders articles table" do
    get admin_news_bias_figures_show_path(@garry)
    assert_response :success
    assert_select "h2", text: /Articles Mentioning/
    assert_select "th", text: "Article"
    assert_select "th", text: "Publication"
    assert_select "th", text: "Bias"
  end

  test "show renders breadcrumb with people link" do
    get admin_news_bias_figures_show_path(@garry)
    assert_response :success
    assert_select "a", text: "News Bias"
    assert_select "a", text: "People"
  end

  test "show renders affiliation" do
    get admin_news_bias_figures_show_path(@garry)
    assert_response :success
    assert_match "Y Combinator CEO", response.body
  end

  test "show renders figure with multiple mentions" do
    get admin_news_bias_figures_show_path(@breed)
    assert_response :success
    assert_select "h1", text: "London Breed"
  end
end
