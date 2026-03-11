require "test_helper"

class Admin::CaptainControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    Rails.cache.clear
  end

  # ═══ show ═══

  test "show renders successfully" do
    get admin_captain_path
    assert_response :success
    assert_select "h1", "Captain API"
  end

  test "show displays budget gauge KPIs" do
    CaptainApiLog.create!(endpoint: "search", dataset: "washpost", caller_name: "fact_check",
      query: "test query", result_count: 5, response_time_ms: 200, cache_hit: false)

    get admin_captain_path
    assert_response :success
    assert_match "API Calls Used", response.body
    assert_match "Remaining", response.body
    assert_match "Daily Rate", response.body
    assert_match "Status", response.body
  end

  test "show handles empty state without crash" do
    get admin_captain_path
    assert_response :success
    assert_match "No API calls logged yet", response.body
  end

  test "show displays log entries" do
    3.times do |i|
      CaptainApiLog.create!(endpoint: "search", dataset: "nytimes", caller_name: "post_research",
        query: "query #{i}", result_count: i, response_time_ms: 100 + i * 50, cache_hit: false)
    end

    get admin_captain_path
    assert_response :success
    # All 3 log entries should appear in the response
    assert_match "query 0", response.body
    assert_match "query 1", response.body
    assert_match "query 2", response.body
  end

  test "show filters by caller" do
    CaptainApiLog.create!(endpoint: "search", dataset: "washpost", caller_name: "fact_check",
      query: "fact query", result_count: 3, response_time_ms: 150, cache_hit: false)
    CaptainApiLog.create!(endpoint: "search", dataset: "nytimes", caller_name: "post_research",
      query: "research query", result_count: 5, response_time_ms: 200, cache_hit: false)

    get admin_captain_path(caller: "fact_check")
    assert_response :success
    assert_match "fact query", response.body
    assert_no_match(/research query/, response.body)
  end

  test "show filters by zero results" do
    CaptainApiLog.create!(endpoint: "search", dataset: "washpost", caller_name: "fact_check",
      query: "found results", result_count: 5, response_time_ms: 150, cache_hit: false)
    CaptainApiLog.create!(endpoint: "search", dataset: "nytimes", caller_name: "fact_check",
      query: "zero hit query", result_count: 0, response_time_ms: 200, cache_hit: false)

    get admin_captain_path(zero_results: "1")
    assert_response :success
    assert_match "zero hit query", response.body
    assert_no_match(/found results/, response.body)
  end

  test "show filters by errors" do
    CaptainApiLog.create!(endpoint: "search", dataset: "washpost", caller_name: "fact_check",
      query: "good query text", result_count: 3, response_time_ms: 150, cache_hit: false)
    CaptainApiLog.create!(endpoint: "search", dataset: "nytimes", caller_name: "fact_check",
      query: "bad query text", result_count: 0, response_time_ms: 200, cache_hit: false,
      error: true, error_message: "Timeout")

    get admin_captain_path(errors: "1")
    assert_response :success
    assert_match "bad query text", response.body
    assert_no_match(/good query text/, response.body)
  end

  test "show filters by period" do
    CaptainApiLog.create!(endpoint: "search", dataset: "washpost", caller_name: "fact_check",
      query: "today query text", result_count: 3, response_time_ms: 150, cache_hit: false,
      created_at: Time.current)
    CaptainApiLog.create!(endpoint: "search", dataset: "nytimes", caller_name: "fact_check",
      query: "old query text", result_count: 2, response_time_ms: 200, cache_hit: false,
      created_at: 2.weeks.ago)

    get admin_captain_path(period: "today")
    assert_response :success
    assert_match "today query text", response.body
    assert_no_match(/old query text/, response.body)
  end

  test "show displays per-dataset hit rates" do
    CaptainApiLog.create!(endpoint: "search", dataset: "washpost", caller_name: "fact_check",
      query: "hit query", result_count: 5, response_time_ms: 150, cache_hit: false)
    CaptainApiLog.create!(endpoint: "search", dataset: "washpost", caller_name: "fact_check",
      query: "miss query", result_count: 0, response_time_ms: 200, cache_hit: false)

    get admin_captain_path
    assert_response :success
    assert_match "Hit Rate by Dataset", response.body
    assert_match "50%", response.body # 1 of 2 had results
  end

  test "show renders pagination when more than 50 logs" do
    51.times do |i|
      CaptainApiLog.create!(endpoint: "search", dataset: "washpost", caller_name: "fact_check",
        query: "paginate query #{i}", result_count: 1, response_time_ms: 100, cache_hit: false)
    end

    get admin_captain_path
    assert_response :success
    assert_select "nav.pagy" # series_nav renders a nav.pagy element
  end

  test "show displays per-caller breakdown" do
    CaptainApiLog.create!(endpoint: "search", dataset: "washpost", caller_name: "fact_check",
      query: "fc query", result_count: 3, response_time_ms: 150, cache_hit: false)
    CaptainApiLog.create!(endpoint: "search", dataset: "nytimes", caller_name: "news_scan",
      query: "ns query", result_count: 5, response_time_ms: 200, cache_hit: false)

    get admin_captain_path
    assert_response :success
    assert_match "Calls by Feature", response.body
    assert_match "Fact check", response.body
    assert_match "News scan", response.body
  end

  # ═══ test_query ═══

  test "test_query returns search results" do
    CaptainService.stubs(:search_all).returns({ results: [{ title: "Test Article", url: "https://example.com" }], errors: {} })

    post test_query_admin_captain_path, params: { query: "housing policy", optimize: "0" }, as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert_equal "housing policy", json["original_query"]
    assert_equal 1, json["result_count"]
    assert_equal "Test Article", json["results"][0]["title"]
  end

  test "test_query with deterministic optimize flag" do
    CaptainService.stubs(:search_all).returns({ results: [], errors: {} })

    post test_query_admin_captain_path, params: { query: "What is the housing policy in San Francisco?", optimize: "deterministic" }, as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert json["deterministic_query"].present?
    assert_nil json["llm_simplified_query"]
  end

  test "test_query with llm optimize flag" do
    CaptainService.stubs(:search_all).returns({ results: [], errors: {} })

    post test_query_admin_captain_path, params: {
      query: "What is the housing policy in San Francisco regarding 40% affordable units?",
      optimize: "llm"
    }, as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert json["deterministic_query"].present?
    assert json["llm_simplified_query"].present?
  end

  test "test_query with legacy optimize=1 uses deterministic" do
    CaptainService.stubs(:search_all).returns({ results: [], errors: {} })

    post test_query_admin_captain_path, params: { query: "What is the housing policy in San Francisco?", optimize: "1" }, as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert json["deterministic_query"].present?
    assert_nil json["llm_simplified_query"]
  end

  test "test_query requires query" do
    post test_query_admin_captain_path, params: { query: "" }, as: :json
    assert_response :unprocessable_entity

    json = JSON.parse(response.body)
    assert_equal "Query is required.", json["error"]
  end

  test "test_query handles captain service error" do
    CaptainService.stubs(:search_all).raises(CaptainService::ServerError.new("API timeout"))

    post test_query_admin_captain_path, params: { query: "test" }, as: :json
    assert_response :service_unavailable

    json = JSON.parse(response.body)
    assert_equal "API timeout", json["error"]
  end

  # ═══ auth ═══

  test "requires admin access" do
    delete session_path
    non_admin = users(:verified_user)
    sign_in_as(non_admin)

    get admin_captain_path
    assert_response :redirect
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
