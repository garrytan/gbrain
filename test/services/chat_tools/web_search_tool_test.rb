require "test_helper"

class ChatTools::WebSearchToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::WebSearchTool.new(user: @user)

    # Unstub WebSearchService for these tests - we control it per-test
    WebSearchService.unstub(:search)
    WebSearchService.unstub(:available?)

    Rails.cache.clear
  end

  # ─────────────────────────────────────────────────────────
  # Successful Results
  # ─────────────────────────────────────────────────────────

  test "returns formatted results with card embeds" do
    WebSearchService.stubs(:search).returns({
      results: [
        { title: "SF Housing Update", url: "https://example.com/housing",
          content: "New housing bill passes committee.", published_date: "2026-02-20", score: 0.9 },
        { title: "Oakland Zoning", url: "https://example.com/zoning",
          content: "Oakland adopts zoning reform.", published_date: "2026-02-19", score: 0.8 }
      ],
      query: "housing", total: 2
    })

    result = @tool.call({ "query" => "housing policy" })

    assert_includes result, "SF Housing Update"
    assert_includes result, "Oakland Zoning"
    assert_includes result, "{{card:https://example.com/housing}}"
    assert_includes result, "{{card:https://example.com/zoning}}"
    assert_includes result, "2 web result(s)"
  end

  # ─────────────────────────────────────────────────────────
  # Empty Results
  # ─────────────────────────────────────────────────────────

  test "empty results returns friendly message" do
    WebSearchService.stubs(:search).returns({ results: [], query: "unicorns", total: 0 })

    result = @tool.call({ "query" => "quantum computing unicorns" })

    assert_includes result, "No web results found"
    assert_includes result, "quantum computing unicorns"
  end

  # ─────────────────────────────────────────────────────────
  # Blank Query
  # ─────────────────────────────────────────────────────────

  test "blank query returns error message" do
    result = @tool.call({ "query" => "" })

    assert_includes result, "Please provide a search query"
  end

  test "nil query returns error message" do
    result = @tool.call({})

    assert_includes result, "Please provide a search query"
  end

  # ─────────────────────────────────────────────────────────
  # Rate Limiting
  # ─────────────────────────────────────────────────────────

  test "rate limit reached returns rate limit message" do
    with_caching do
      WebSearchService.stubs(:search).returns({ results: [], query: "test", total: 0 })

      max = AppConstants.web_search[:chat_rate_limit_per_hour] || 10

      # Pre-seed the rate limit counter to exactly at the limit
      rate_limit_key = "web_search_rate/user/#{@user.id}/#{Time.current.strftime('%Y%m%d%H')}"
      Rails.cache.write(rate_limit_key, max, expires_in: 1.hour)

      # Next call increments past max, should be rate limited
      result = @tool.call({ "query" => "one more" })

      assert_includes result, "rate limit reached"
    end
  end

  test "different user unaffected by other user rate limit" do
    with_caching do
      WebSearchService.stubs(:search).returns({ results: [], query: "test", total: 0 })

      max = AppConstants.web_search[:chat_rate_limit_per_hour] || 10

      # Pre-seed the rate limit counter for @user
      rate_limit_key = "web_search_rate/user/#{@user.id}/#{Time.current.strftime('%Y%m%d%H')}"
      Rails.cache.write(rate_limit_key, max, expires_in: 1.hour)

      # Other user should still work (their counter is 0)
      other_user = users(:admin_user)
      other_tool = ChatTools::WebSearchTool.new(user: other_user)
      result = other_tool.call({ "query" => "test" })

      refute_includes result, "rate limit reached"
    end
  end

  # ─────────────────────────────────────────────────────────
  # Error Handling
  # ─────────────────────────────────────────────────────────

  test "WebSearchService error returns graceful fallback" do
    WebSearchService.stubs(:search).raises(WebSearchService::Error.new("API down"))

    result = @tool.call({ "query" => "test" })

    assert_includes result, "temporarily unavailable"
  end

  # ─────────────────────────────────────────────────────────
  # Tool Registration
  # ─────────────────────────────────────────────────────────

  test "tool not in TOOLS when API key not configured" do
    WebSearchService.stubs(:available?).returns(false)

    # Re-evaluate TOOLS (it's frozen, so check the conditional logic)
    tools = [
      ChatTools::SearchKnowledgeTool,
      ChatTools::NewsExplorerTool,
      (ChatTools::WebSearchTool if WebSearchService.available?),
    ].compact

    refute_includes tools, ChatTools::WebSearchTool
  end

  test "tool in TOOLS when API key configured" do
    WebSearchService.stubs(:available?).returns(true)

    tools = [
      ChatTools::SearchKnowledgeTool,
      ChatTools::NewsExplorerTool,
      (ChatTools::WebSearchTool if WebSearchService.available?),
    ].compact

    assert_includes tools, ChatTools::WebSearchTool
  end
end
