require "test_helper"

class WebSearchServiceTest < ActiveSupport::TestCase
  setup do
    # Unstub for these tests - we'll stub the HTTP layer directly
    WebSearchService.unstub(:search)
    WebSearchService.unstub(:available?)

    @api_key = "test-exa-api-key"
    Rails.application.credentials.stubs(:dig).with(:exa, :api_key).returns(@api_key)

    # Disable caching for tests
    Rails.cache.clear
  end

  # ─────────────────────────────────────────────────────────
  # Error Hierarchy
  # ─────────────────────────────────────────────────────────

  test "error hierarchy inherits correctly" do
    assert WebSearchService::ClientError < WebSearchService::Error
    assert WebSearchService::ServerError < WebSearchService::Error
    assert WebSearchService::RateLimitError < WebSearchService::Error
    assert WebSearchService::Error < StandardError
  end

  # ─────────────────────────────────────────────────────────
  # Availability Check
  # ─────────────────────────────────────────────────────────

  test "available? returns true when API key configured" do
    assert WebSearchService.available?
  end

  test "available? returns false when no API key" do
    Rails.application.credentials.stubs(:dig).with(:exa, :api_key).returns(nil)
    ENV.stubs(:[]).with("EXA_API_KEY").returns(nil)
    # Also need to handle the [] method for ENV
    ENV.stubs(:fetch).with("EXA_API_KEY", nil).returns(nil)

    refute WebSearchService.available?
  end

  # ─────────────────────────────────────────────────────────
  # Successful Search
  # ─────────────────────────────────────────────────────────

  test "search returns normalized results on 200" do
    stub_exa_response(200, {
      "results" => [
        {
          "title" => "SF Housing Crisis Deepens",
          "url" => "https://example.com/housing",
          "text" => "Housing supply remains critically low in San Francisco.",
          "publishedDate" => "2026-02-20T10:00:00Z",
          "score" => 0.95
        },
        {
          "title" => "Oakland Zoning Reform",
          "url" => "https://example.com/zoning",
          "text" => "Oakland adopts sweeping zoning changes.",
          "publishedDate" => "2026-02-19T08:00:00Z",
          "score" => 0.87
        }
      ]
    })

    result = WebSearchService.search("SF housing crisis")

    assert_equal "SF housing crisis", result[:query]
    assert_equal 2, result[:total]
    assert_equal 2, result[:results].size

    first = result[:results].first
    assert_equal "SF Housing Crisis Deepens", first[:title]
    assert_equal "https://example.com/housing", first[:url]
    assert_includes first[:content], "Housing supply"
    assert_equal "2026-02-20T10:00:00Z", first[:published_date]
    assert_equal 0.95, first[:score]
  end

  test "search returns empty results on 200 with no matches" do
    stub_exa_response(200, { "results" => [] })

    result = WebSearchService.search("quantum computing unicorns")

    assert_equal [], result[:results]
    assert_equal 0, result[:total]
  end

  test "search handles malformed results gracefully" do
    stub_exa_response(200, {
      "results" => [
        { "url" => "https://example.com/partial" },
        { "title" => "No URL" }
      ]
    })

    result = WebSearchService.search("test query")

    assert_equal 2, result[:results].size
    assert_nil result[:results][0][:title]
    assert_nil result[:results][0][:content]
    assert_nil result[:results][1][:url]
  end

  # ─────────────────────────────────────────────────────────
  # Content Truncation
  # ─────────────────────────────────────────────────────────

  test "truncates content longer than max_content_chars" do
    long_content = "x" * 5000
    stub_exa_response(200, {
      "results" => [
        { "title" => "Long Article", "url" => "https://example.com/long", "text" => long_content }
      ]
    })

    result = WebSearchService.search("test")

    assert result[:results].first[:content].length <= 2000 + 3 # +3 for "..."
  end

  # ─────────────────────────────────────────────────────────
  # Error Handling
  # ─────────────────────────────────────────────────────────

  test "429 raises RateLimitError" do
    stub_exa_response(429, { "error" => "Too many requests" }, headers: { "retry-after" => "30" })

    error = assert_raises(WebSearchService::RateLimitError) do
      WebSearchService.search("test")
    end

    assert_equal 30, error.retry_after
  end

  test "401 raises ClientError" do
    stub_exa_response(401, { "error" => "Invalid API key" })

    error = assert_raises(WebSearchService::ClientError) do
      WebSearchService.search("test")
    end

    assert_equal 401, error.status_code
  end

  test "400 raises ClientError with message" do
    stub_exa_response(400, { "error" => "Bad query format" })

    error = assert_raises(WebSearchService::ClientError) do
      WebSearchService.search("test")
    end

    assert_includes error.message, "Bad query format"
    assert_equal 400, error.status_code
  end

  test "500 raises ServerError" do
    stub_exa_response(500, {})

    assert_raises(WebSearchService::ServerError) do
      WebSearchService.search("test")
    end
  end

  test "nil API key raises Error" do
    Rails.application.credentials.stubs(:dig).with(:exa, :api_key).returns(nil)
    ENV.stubs(:[]).with("EXA_API_KEY").returns(nil)

    error = assert_raises(WebSearchService::Error) do
      WebSearchService.search("test")
    end

    assert_includes error.message, "not configured"
  end

  test "blank query raises Error" do
    assert_raises(WebSearchService::Error) do
      WebSearchService.search("")
    end

    assert_raises(WebSearchService::Error) do
      WebSearchService.search("   ")
    end
  end

  # ─────────────────────────────────────────────────────────
  # Retry Behavior
  # ─────────────────────────────────────────────────────────

  test "retries on transient network errors then raises ServerError" do
    # Stub connection to raise timeout on every call
    faraday_conn = mock("faraday_connection")
    faraday_conn.stubs(:post).raises(Faraday::TimeoutError.new("timeout"))
    WebSearchService.stubs(:connection).returns(faraday_conn)
    WebSearchService.stubs(:sleep) # Don't actually sleep in tests

    error = assert_raises(WebSearchService::ServerError) do
      WebSearchService.search("test")
    end

    assert_includes error.message, "Network error"
    assert_includes error.message, "#{WebSearchService::MAX_RETRIES} retries"
  end

  # ─────────────────────────────────────────────────────────
  # Caching
  # ─────────────────────────────────────────────────────────

  test "caches results for same query" do
    stub_exa_response(200, { "results" => [{ "title" => "Result 1", "url" => "https://example.com" }] })

    result1 = WebSearchService.search("cached query")
    result2 = WebSearchService.search("cached query")

    assert_equal result1, result2
  end

  test "different params produce different cache keys" do
    call_count = 0
    # Use a sequence to track calls
    WebSearchService.stubs(:execute_search).with { call_count += 1; true }.returns(
      { results: [], query: "test", total: 0 }
    )

    WebSearchService.search("test", num_results: 3)
    WebSearchService.search("test", num_results: 5)

    assert_equal 2, call_count
  end

  test "cache key normalizes whitespace and case" do
    stub_exa_response(200, { "results" => [{ "title" => "Result", "url" => "https://example.com" }] })

    result1 = WebSearchService.search("SF Housing")
    result2 = WebSearchService.search("sf  housing")

    # Results should be identical (same cache entry), just query field differs
    assert_equal result1[:results], result2[:results]
    assert_equal result1[:total], result2[:total]
  end

  # ─────────────────────────────────────────────────────────
  # Parameter Clamping
  # ─────────────────────────────────────────────────────────

  test "num_results clamped to valid range" do
    stub_exa_response(200, { "results" => [] })

    # Should not raise - clamped to 1
    result = WebSearchService.search("test", num_results: 0)
    assert_kind_of Hash, result

    # Should not raise - clamped to max
    result = WebSearchService.search("test", num_results: 100)
    assert_kind_of Hash, result
  end

  # ─────────────────────────────────────────────────────────
  # Request Body
  # ─────────────────────────────────────────────────────────

  test "includes category in request body" do
    # Test the build_request_body method directly via send
    body = WebSearchService.send(:build_request_body, "test",
      num_results: 3, include_content: true, category: "news", start_date: nil)

    assert_equal "news", body[:category]
  end

  test "includes start_date in request body" do
    body = WebSearchService.send(:build_request_body, "test",
      num_results: 3, include_content: true, category: nil, start_date: "2026-02-01")

    assert_equal "2026-02-01", body[:startPublishedDate]
  end

  test "omits category and start_date when nil" do
    body = WebSearchService.send(:build_request_body, "test",
      num_results: 3, include_content: true, category: nil, start_date: nil)

    refute body.key?(:category)
    refute body.key?(:startPublishedDate)
  end

  test "includes content settings when include_content is true" do
    body = WebSearchService.send(:build_request_body, "test",
      num_results: 3, include_content: true, category: nil, start_date: nil)

    assert body[:contents].present?
    assert body[:contents][:text][:maxCharacters] > 0
  end

  test "omits content settings when include_content is false" do
    body = WebSearchService.send(:build_request_body, "test",
      num_results: 3, include_content: false, category: nil, start_date: nil)

    refute body.key?(:contents)
  end

  test "includes includeDomains in request body when provided" do
    body = WebSearchService.send(:build_request_body, "test",
      num_results: 3, include_content: true, category: nil, start_date: nil,
      include_domains: ["ballotpedia.org"])

    assert_equal ["ballotpedia.org"], body[:includeDomains]
  end

  test "omits includeDomains when not provided" do
    body = WebSearchService.send(:build_request_body, "test",
      num_results: 3, include_content: true, category: nil, start_date: nil)

    refute body.key?(:includeDomains)
  end

  test "include_domains affects cache key" do
    call_count = 0
    WebSearchService.stubs(:execute_search).with { call_count += 1; true }.returns(
      { results: [], query: "test", total: 0 }
    )

    WebSearchService.search("test", include_domains: ["ballotpedia.org"])
    WebSearchService.search("test", include_domains: ["wikipedia.org"])
    WebSearchService.search("test") # no domains

    assert_equal 3, call_count
  end

  # ─────────────────────────────────────────────────────────
  # fetch_content
  # ─────────────────────────────────────────────────────────

  test "fetch_content returns content for valid URL" do
    stub_exa_response(200, {
      "results" => [
        { "title" => "Ballotpedia Page", "url" => "https://ballotpedia.org/Test", "text" => "Full page content here." }
      ]
    })

    result = WebSearchService.fetch_content("https://ballotpedia.org/Test")

    assert_equal "Ballotpedia Page", result[:title]
    assert_equal "https://ballotpedia.org/Test", result[:url]
    assert_equal "Full page content here.", result[:content]
  end

  test "fetch_content raises Error for blank URL" do
    error = assert_raises(WebSearchService::Error) do
      WebSearchService.fetch_content("")
    end

    assert_includes error.message, "blank"
  end

  test "fetch_content raises Error for nil URL" do
    error = assert_raises(WebSearchService::Error) do
      WebSearchService.fetch_content(nil)
    end

    assert_includes error.message, "blank"
  end

  test "fetch_content raises Error when no API key configured" do
    Rails.application.credentials.stubs(:dig).with(:exa, :api_key).returns(nil)
    ENV.stubs(:[]).with("EXA_API_KEY").returns(nil)

    error = assert_raises(WebSearchService::Error) do
      WebSearchService.fetch_content("https://example.com")
    end

    assert_includes error.message, "not configured"
  end

  test "fetch_content raises ServerError on 500" do
    stub_exa_response(500, {})

    assert_raises(WebSearchService::ServerError) do
      WebSearchService.fetch_content("https://example.com")
    end
  end

  test "fetch_content raises ClientError on 400" do
    stub_exa_response(400, { "error" => "Invalid URL format" })

    error = assert_raises(WebSearchService::ClientError) do
      WebSearchService.fetch_content("https://example.com")
    end

    assert_includes error.message, "Invalid URL format"
  end

  test "fetch_content raises RateLimitError on 429" do
    stub_exa_response(429, { "error" => "Too many requests" }, headers: { "retry-after" => "45" })

    error = assert_raises(WebSearchService::RateLimitError) do
      WebSearchService.fetch_content("https://example.com")
    end

    assert_equal 45, error.retry_after
  end

  test "fetch_content raises Error when results are empty" do
    stub_exa_response(200, { "results" => [] })

    assert_raises(WebSearchService::Error) do
      WebSearchService.fetch_content("https://example.com/nonexistent")
    end
  end

  test "fetch_content retries on transient network errors" do
    faraday_conn = mock("faraday_connection")
    faraday_conn.stubs(:post).raises(Faraday::TimeoutError.new("timeout"))
    WebSearchService.stubs(:connection).returns(faraday_conn)
    WebSearchService.stubs(:sleep)

    error = assert_raises(WebSearchService::ServerError) do
      WebSearchService.fetch_content("https://example.com")
    end

    assert_includes error.message, "Network error"
    assert_includes error.message, "#{WebSearchService::MAX_RETRIES} retries"
  end

  private

  def stub_exa_response(status, body, headers: {})
    response = stub(
      status: status,
      body: body,
      headers: headers
    )

    faraday_conn = mock("faraday_connection")
    faraday_conn.stubs(:post).returns(response)
    WebSearchService.stubs(:connection).returns(faraday_conn)
  end
end
