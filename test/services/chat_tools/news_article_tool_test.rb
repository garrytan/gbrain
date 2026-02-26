require "test_helper"

class ChatTools::NewsArticleToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::NewsArticleTool.new(user: @user)

    # Unstub Captain for these tests — we'll stub specific methods per test
    CaptainService.unstub(:fetch_article)
    CaptainService.unstub(:search)
    CaptainService.unstub(:search_all)
    CaptainService.unstub(:available?)
  end

  # --- tool definition ---

  test "tool name is search_news_articles" do
    assert_equal "search_news_articles", ChatTools::NewsArticleTool.name
  end

  test "input schema has expected properties" do
    schema = ChatTools::NewsArticleTool.input_schema
    assert_equal %w[article_url limit query source], schema[:properties].keys.map(&:to_s).sort
  end

  test "no required fields" do
    schema = ChatTools::NewsArticleTool.input_schema
    assert_empty schema[:required]
  end

  # --- fetch by URL ---

  test "fetches specific article by URL" do
    CaptainService.stubs(:supported_url?).returns(true)
    CaptainService.stubs(:fetch_article).returns({
      title: "Ukraine Peace Deal",
      author: "John Smith",
      date: "2026-02-07",
      content: "Full article markdown content about the deal.",
      chars: 3000,
      url: "https://www.washingtonpost.com/world/article",
      dataset: "washpost"
    })

    result = @tool.call({ "article_url" => "https://www.washingtonpost.com/world/article" })

    assert_includes result, "Ukraine Peace Deal"
    assert_includes result, "John Smith"
    assert_includes result, "Full article markdown content"
    assert_includes result, "{{card:https://www.washingtonpost.com/world/article|Ukraine Peace Deal}}"
  end

  test "rejects unsupported URL" do
    CaptainService.stubs(:supported_url?).returns(false)

    result = @tool.call({ "article_url" => "https://www.cnn.com/article" })

    assert_includes result, "not supported"
  end

  test "returns error message when fetch_article fails" do
    CaptainService.stubs(:supported_url?).returns(true)
    CaptainService.stubs(:fetch_article).raises(CaptainService::Error.new("Article not found"))

    result = @tool.call({ "article_url" => "https://www.washingtonpost.com/world/article" })

    assert_includes result, "temporarily unavailable"
  end

  # --- search ---

  test "searches single source" do
    CaptainService.stubs(:search).with("washpost", "housing", limit: 5).returns({
      results: [
        { title: "Housing Article", url: "https://washingtonpost.com/housing", snippet: "About housing...", date: "2026-02-01", source: "washpost" }
      ],
      total_results: 1,
      query: "housing"
    })

    result = @tool.call({ "query" => "housing", "source" => "washpost" })

    assert_includes result, "Housing Article"
    assert_includes result, "washpost"
  end

  test "searches all sources when no source specified" do
    CaptainService.stubs(:search_all).with("housing", limit_per_dataset: 5).returns({
      results: [
        { title: "WaPo Article", url: "https://washingtonpost.com/1", snippet: "...", date: "2026-02-01" },
        { title: "NYT Article", url: "https://nytimes.com/1", snippet: "...", date: "2026-02-01" }
      ],
      errors: []
    })

    result = @tool.call({ "query" => "housing" })

    assert_includes result, "WaPo Article"
    assert_includes result, "NYT Article"
    assert_includes result, "2 article(s)"
  end

  test "shows partial error note when some sources fail" do
    CaptainService.stubs(:search_all).returns({
      results: [
        { title: "WaPo Article", url: "https://washingtonpost.com/1", snippet: "...", date: "2026-02-01" }
      ],
      errors: ["nytimes: Dataset service unavailable"]
    })

    result = @tool.call({ "query" => "housing" })

    assert_includes result, "WaPo Article"
    assert_includes result, "Some sources had errors"
    assert_includes result, "nytimes"
  end

  test "returns no results message when empty" do
    CaptainService.stubs(:search_all).returns({ results: [], errors: [] })

    result = @tool.call({ "query" => "xyznonexistent" })

    assert_includes result, "No articles found"
  end

  # --- error handling ---

  test "returns error message on CaptainService error" do
    CaptainService.stubs(:search_all).raises(CaptainService::Error.new("Service down"))

    result = @tool.call({ "query" => "test" })

    assert_includes result, "temporarily unavailable"
  end

  # --- validation ---

  test "requires query or article_url" do
    result = @tool.call({})

    assert_includes result, "Please provide"
  end

  # --- rate limiting ---

  test "rate limits after max requests" do
    CaptainService.stubs(:search_all).returns({ results: [], errors: [] })

    # Stub cache.increment to return 11 (over the limit of 10)
    Rails.cache.stubs(:increment).returns(11)

    result = @tool.call({ "query" => "test" })

    assert_includes result, "rate limit reached"
  end
end
