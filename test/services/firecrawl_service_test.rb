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

    filtered = FirecrawlService.filter_new_urls(urls)

    assert_equal 2, filtered.count
    assert_not_includes filtered, existing_url
    assert_includes filtered, "https://example.com/new-article-1"
    assert_includes filtered, "https://example.com/new-article-2"
  end

  test "filter_new_urls returns empty array for empty input" do
    filtered = FirecrawlService.filter_new_urls([])
    assert_equal [], filtered
  end

  test "filter_new_urls returns all URLs when none exist" do
    urls = [
      "https://example.com/article-1",
      "https://example.com/article-2"
    ]

    filtered = FirecrawlService.filter_new_urls(urls)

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
