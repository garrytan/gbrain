require "test_helper"

class SearchControllerTest < ActionDispatch::IntegrationTest
  setup do
    # Refresh search vectors since fixture loading disables triggers
    ActiveRecord::Base.connection.execute(
      "UPDATE posts SET search_vector = posts_build_search_vector(posts.*)"
    )
  end

  test "GET /search returns HTML page" do
    get search_path(q: "housing")
    assert_response :success
    assert_includes response.body, "Why Housing Matters"
  end

  test "GET /search.json returns JSON results" do
    get search_path(q: "housing", typeahead: "true", format: :json)
    assert_response :success

    json = JSON.parse(response.body)
    assert_equal "housing", json["query"]
    assert json["results"].any?, "Should have results"

    result = json["results"].first
    assert result["title"].present?
    assert result["url"].present?
    assert_equal "post", result["type"]
  end

  test "typeahead returns limited results" do
    get search_path(q: "the", typeahead: "true", format: :json)
    assert_response :success

    json = JSON.parse(response.body)
    assert json["results"].length <= SearchService::TYPEAHEAD_LIMIT
  end

  test "empty query returns empty state" do
    get search_path(q: "")
    assert_response :success
    assert_select "input[name=q]"
  end

  test "empty query JSON returns empty results" do
    get search_path(q: "", format: :json)
    assert_response :success

    json = JSON.parse(response.body)
    assert_equal [], json["results"]
  end

  test "unauthenticated users can search" do
    get search_path(q: "housing")
    assert_response :success
  end

  test "draft posts excluded from results" do
    get search_path(q: "Draft Post", format: :json)
    assert_response :success

    json = JSON.parse(response.body)
    titles = json["results"].map { |r| r["title"] }
    refute_includes titles, "Draft Post"
  end

  test "search page without query shows search input" do
    get search_path
    assert_response :success
    assert_select "input[name=q]"
  end
end
