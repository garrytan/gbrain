require "test_helper"

class Admin::NewsBiasEntitiesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @yc = entities(:y_combinator)
    @planning = entities(:sf_planning)
    @housing = entities(:housing_rights)
    sign_in_as @admin
  end

  # ─────────────────────────────────────────────────────────
  # Auth
  # ─────────────────────────────────────────────────────────

  test "requires admin" do
    sign_out
    sign_in_as users(:regular_user)
    get admin_news_bias_entities_path
    assert_redirected_to root_path
  end

  # ─────────────────────────────────────────────────────────
  # INDEX
  # ─────────────────────────────────────────────────────────

  test "index renders successfully" do
    get admin_news_bias_entities_path
    assert_response :success
    assert_select "h1", text: "Organizations"
  end

  test "index shows total entities count" do
    get admin_news_bias_entities_path
    assert_response :success
    assert_match(/\d+ organizations tracked/, response.body)
  end

  test "index renders table with entity columns" do
    get admin_news_bias_entities_path
    assert_response :success
    assert_select "th", text: "Name"
    assert_select "th", text: "Mentions"
    assert_select "th", text: "Sentiment"
    assert_select "th", text: "Intensity"
  end

  test "index shows entity links" do
    get admin_news_bias_entities_path
    assert_response :success
    assert_select "a.link", minimum: 1
  end

  test "index search filters results" do
    get admin_news_bias_entities_path, params: { q: "Y Combinator" }
    assert_response :success
    assert_match "Y Combinator", response.body
  end

  test "index search empty result shows message" do
    get admin_news_bias_entities_path, params: { q: "zzzznonexistent" }
    assert_response :success
    assert_select ".empty-state", text: /No organizations found matching/
  end

  test "index renders breadcrumb" do
    get admin_news_bias_entities_path
    assert_response :success
    assert_select "a", text: "News Bias"
  end

  test "index shows entity type badges" do
    get admin_news_bias_entities_path
    assert_response :success
    assert_select ".badge", minimum: 1
  end

  # ─────────────────────────────────────────────────────────
  # SHOW
  # ─────────────────────────────────────────────────────────

  test "show renders entity detail" do
    get admin_news_bias_entities_show_path(@yc)
    assert_response :success
    assert_select "h1", text: "Y Combinator"
  end

  test "show renders stat cards" do
    get admin_news_bias_entities_show_path(@yc)
    assert_response :success
    assert_select ".stat-card", minimum: 4
    assert_select ".stat-label", text: "Mentions"
    assert_select ".stat-label", text: "Positive"
    assert_select ".stat-label", text: "Negative"
    assert_select ".stat-label", text: "Publications"
  end

  test "show renders sentiment distribution" do
    get admin_news_bias_entities_show_path(@yc)
    assert_response :success
    assert_select ".dist-bar"
  end

  test "show renders publication breakdown" do
    get admin_news_bias_entities_show_path(@planning)
    assert_response :success
    assert_select "h2", text: "Sentiment by Publication"
  end

  test "show renders articles table" do
    get admin_news_bias_entities_show_path(@yc)
    assert_response :success
    assert_select "h2", text: /Articles Mentioning/
    assert_select "th", text: "Article"
    assert_select "th", text: "Publication"
    assert_select "th", text: "Bias"
  end

  test "show renders breadcrumb with organizations link" do
    get admin_news_bias_entities_show_path(@yc)
    assert_response :success
    assert_select "a", text: "News Bias"
    assert_select "a", text: "Organizations"
  end

  test "show renders entity type badge" do
    get admin_news_bias_entities_show_path(@yc)
    assert_response :success
    assert_select ".badge", text: "company"
  end

  test "show renders entity with multiple mentions" do
    get admin_news_bias_entities_show_path(@planning)
    assert_response :success
    assert_select "h1", text: "SF Planning Department"
  end
end
