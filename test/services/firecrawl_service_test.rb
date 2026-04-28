require "test_helper"

class FirecrawlServiceTest < ActiveSupport::TestCase
  test "filter_new_urls excludes existing ContentSources" do
    # Create an existing content source
    existing_url = "https://example.com/existing-article"
    ContentSource.create!(
      source_url: existing_url,
      source_type: "blog_post",
      title: "Existing Article"
    )

    urls = [
      existing_url,
      "https://example.com/new-article-1",
      "https://example.com/new-article-2"
    ]

    filtered = FirecrawlService.filter_new_urls(urls, newsroom: Newsroom.default)

    assert_equal 2, filtered.count
    assert_not_includes filtered, existing_url
    assert_includes filtered, "https://example.com/new-article-1"
    assert_includes filtered, "https://example.com/new-article-2"
  end

  test "filter_new_urls returns empty array for empty input" do
    filtered = FirecrawlService.filter_new_urls([], newsroom: Newsroom.default)
    assert_equal [], filtered
  end

  test "filter_new_urls returns all URLs when none exist" do
    urls = [
      "https://example.com/article-1",
      "https://example.com/article-2"
    ]

    filtered = FirecrawlService.filter_new_urls(urls, newsroom: Newsroom.default)

    assert_equal urls, filtered
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # ERROR CLASS TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "ClientError stores status code" do
    error = FirecrawlService::ClientError.new("Forbidden", status_code: 403)

    assert_equal 403, error.status_code
    assert_equal "Forbidden", error.message
  end

  test "ServerError stores status code" do
    error = FirecrawlService::ServerError.new("Bad Gateway", status_code: 502)

    assert_equal 502, error.status_code
    assert_equal "Bad Gateway", error.message
  end

  test "RateLimitError stores retry_after" do
    error = FirecrawlService::RateLimitError.new("Rate limited", retry_after: 60)

    assert_equal 60, error.retry_after
    assert_equal "Rate limited", error.message
  end

  test "RateLimitError has nil retry_after by default" do
    error = FirecrawlService::RateLimitError.new("Rate limited")

    assert_nil error.retry_after
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # ERROR CLASSIFICATION TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "extract_status_code detects 429 from message" do
    code = FirecrawlService.extract_status_code("Rate limit exceeded (429)", nil)
    assert_equal 429, code
  end

  test "extract_status_code detects 403 from message" do
    code = FirecrawlService.extract_status_code("Access forbidden", nil)
    assert_equal 403, code
  end

  test "extract_status_code detects 404 from message" do
    code = FirecrawlService.extract_status_code("Page not found", nil)
    assert_equal 404, code
  end

  test "extract_status_code detects 500 from message" do
    code = FirecrawlService.extract_status_code("Internal server error", nil)
    assert_equal 500, code
  end

  test "extract_status_code returns nil for unknown errors" do
    code = FirecrawlService.extract_status_code("Unknown error occurred", nil)
    assert_nil code
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # ERROR RAISING TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "raise_appropriate_error raises RateLimitError for 429" do
    assert_raises FirecrawlService::RateLimitError do
      FirecrawlService.raise_appropriate_error("http://example.com", "Rate limit (429)")
    end
  end

  test "raise_appropriate_error raises ClientError for 4xx" do
    assert_raises FirecrawlService::ClientError do
      FirecrawlService.raise_appropriate_error("http://example.com", "Forbidden (403)")
    end
  end

  test "raise_appropriate_error raises ServerError for 5xx" do
    assert_raises FirecrawlService::ServerError do
      FirecrawlService.raise_appropriate_error("http://example.com", "Bad gateway (502)")
    end
  end

  test "raise_appropriate_error raises generic Error for unknown" do
    assert_raises FirecrawlService::Error do
      FirecrawlService.raise_appropriate_error("http://example.com", "Something went wrong")
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # BYLINE EXTRACTION TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "extract_byline: SF Blueprint style (by + blank line + name)" do
    content = "No items found.\n\nOctober 16, 2025\n\n# A Cabal of Corruption\n\nby\n\nTeam Blueprint\n\nShare\n\nCopied!\n\nArticle body..."
    result = FirecrawlService.send(:extract_byline_from_markdown, content)
    assert_equal "Team Blueprint", result
  end

  test "extract_byline: generic By FirstName LastName" do
    content = "# Some Article Title\n\nBy John Smith\n\nThe article body starts here..."
    result = FirecrawlService.send(:extract_byline_from_markdown, content)
    assert_equal "John Smith", result
  end

  test "extract_byline: By with two authors using and" do
    content = "# Title\n\nBy Jane Doe and Bob Smith\n\nBody..."
    result = FirecrawlService.send(:extract_byline_from_markdown, content)
    assert_equal "Jane Doe and Bob Smith", result
  end

  test "extract_byline: WordPress heading author link" do
    content = "# Article Title\n\n## [Jane Doe](https://missionlocal.org/author/janedoe/)\n\nBody..."
    result = FirecrawlService.send(:extract_byline_from_markdown, content)
    assert_equal "Jane Doe", result
  end

  test "extract_byline: WordPress inline author link (Voice of SF style)" do
    content = "# Article Title\n\nby [Erica Sandberg](https://thevoicesf.org/author/erica-sandberg/) February 18, 2026\n\nBody..."
    result = FirecrawlService.send(:extract_byline_from_markdown, content)
    assert_equal "Erica Sandberg", result
  end

  test "extract_byline: returns nil when no byline pattern found" do
    content = "# Title\n\nJust article text with no byline pattern at all."
    result = FirecrawlService.send(:extract_byline_from_markdown, content)
    assert_nil result
  end

  test "extract_byline: returns nil for blank content" do
    assert_nil FirecrawlService.send(:extract_byline_from_markdown, nil)
    assert_nil FirecrawlService.send(:extract_byline_from_markdown, "")
  end

  test "extract_byline: rejects implausible author (too long)" do
    content = "by\n\n#{'A' * 100}\n\nBody..."
    result = FirecrawlService.send(:extract_byline_from_markdown, content)
    assert_nil result
  end

  test "extract_byline: rejects implausible author (numbers/symbols)" do
    content = "by\n\n123 Main Street\n\nBody..."
    result = FirecrawlService.send(:extract_byline_from_markdown, content)
    assert_nil result
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # RETRY / NETWORK ERROR TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "scrape retries on transient error then succeeds" do
    FirecrawlService.unstub(:scrape)

    mock_result = mock("result")
    mock_result.stubs(:success?).returns(true)
    mock_result.stubs(:metadata).returns({ "title" => "Test", "source_url" => "https://example.com/article" })
    mock_result.stubs(:markdown).returns("Article content")

    mock_response = mock("response")
    mock_response.stubs(:success?).returns(true)
    mock_response.stubs(:result).returns(mock_result)

    # First call raises ECONNREFUSED, second succeeds
    call_count = 0
    Firecrawl::ScrapeRequest.any_instance.stubs(:submit).with do
      call_count += 1
      true
    end.raises(Errno::ECONNREFUSED.new("Connection refused")).then.returns(mock_response)

    FirecrawlService.stubs(:sleep)

    result = FirecrawlService.scrape("https://example.com/article")
    assert_equal "Test", result[:title]
    assert_equal 2, call_count
  end

  test "scrape raises ServerError after exhausting retries" do
    FirecrawlService.unstub(:scrape)

    Firecrawl::ScrapeRequest.any_instance.stubs(:submit).raises(Errno::ECONNREFUSED.new("Connection refused"))
    FirecrawlService.stubs(:sleep)

    error = assert_raises(FirecrawlService::ServerError) do
      FirecrawlService.scrape("https://example.com/article")
    end
    assert_match(/Network error.*ECONNREFUSED/, error.message)
    assert_match(/after 3 attempts/, error.message)
  end

  test "scrape does not retry non-transient errors" do
    FirecrawlService.unstub(:scrape)

    Firecrawl::ScrapeRequest.any_instance.stubs(:submit).raises(ArgumentError.new("bad argument"))

    assert_raises(ArgumentError) do
      FirecrawlService.scrape("https://example.com/article")
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # INHERITANCE TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "all error classes inherit from Error" do
    assert FirecrawlService::ClientError < FirecrawlService::Error
    assert FirecrawlService::ServerError < FirecrawlService::Error
    assert FirecrawlService::RateLimitError < FirecrawlService::Error
  end

  test "rescuing Error catches all subclasses" do
    errors_caught = []

    [
      FirecrawlService::ClientError.new("client"),
      FirecrawlService::ServerError.new("server"),
      FirecrawlService::RateLimitError.new("rate")
    ].each do |error|
      begin
        raise error
      rescue FirecrawlService::Error => e
        errors_caught << e.class
      end
    end

    assert_equal 3, errors_caught.count
    assert_includes errors_caught, FirecrawlService::ClientError
    assert_includes errors_caught, FirecrawlService::ServerError
    assert_includes errors_caught, FirecrawlService::RateLimitError
  end
end
