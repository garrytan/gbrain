require "test_helper"

class GrokSearchServiceTest < ActiveSupport::TestCase
  setup do
    GrokSearchService.any_instance.unstub(:x_search)
    @service = GrokSearchService.new
  end

  # ─── Search limit enforcement ──────────────────────────────────

  test "enforces MAX_SEARCHES cap" do
    assert_equal 10, GrokSearchService::MAX_SEARCHES
  end

  test "returns empty array after reaching search limit" do
    # Stub the HTTP call to avoid real API calls
    @service.stubs(:call_grok_api).returns({
      "output" => [{ "type" => "message", "content" => [{ "type" => "output_text", "text" => "No results" }] }]
    })

    # Exhaust the search limit
    10.times { @service.x_search(query: "test") }

    # 11th should return empty without calling API
    @service.expects(:call_grok_api).never
    result = @service.x_search(query: "test")
    assert_equal [], result
  end

  test "tracks search_count correctly" do
    @service.stubs(:call_grok_api).returns({})

    assert_equal 0, @service.search_count
    @service.x_search(query: "test")
    assert_equal 1, @service.search_count
  end

  test "searches_remaining decrements" do
    @service.stubs(:call_grok_api).returns({})

    assert_equal 10, @service.searches_remaining
    @service.x_search(query: "test")
    assert_equal 9, @service.searches_remaining
  end

  # ─── API call construction ─────────────────────────────────────

  test "builds search prompt with query" do
    prompt = @service.send(:build_search_prompt, "housing SF")
    assert_includes prompt, "housing SF"
    assert_includes prompt, "Search X/Twitter"
  end

  test "builds search prompt with handles filter" do
    prompt = @service.send(:build_search_prompt, "housing", handles: ["garrytan", "sfstandard"])
    assert_includes prompt, "garrytan"
    assert_includes prompt, "sfstandard"
    assert_includes prompt, "From accounts"
  end

  test "builds search prompt with date range" do
    prompt = @service.send(:build_search_prompt, "housing", from_date: "2026-01-01", to_date: "2026-02-01")
    assert_includes prompt, "2026-01-01"
    assert_includes prompt, "2026-02-01"
    assert_includes prompt, "Date range"
  end

  # ─── Response parsing ──────────────────────────────────────────

  test "parses structured tweet results from grok response" do
    response = {
      "output" => [{
        "type" => "message",
        "content" => [{
          "type" => "output_text",
          "text" => '@garrytan said: "Housing crisis is solvable" https://x.com/garrytan/status/12345'
        }]
      }]
    }

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
    assert_equal "garrytan", results[0][:author]
    assert_includes results[0][:url], "x.com/garrytan/status/12345"
  end

  test "falls back to URL extraction when structured parsing fails" do
    response = {
      "output" => [{
        "type" => "message",
        "content" => [{
          "type" => "output_text",
          "text" => "Here's a relevant tweet: https://x.com/sfstandard/status/99999"
        }]
      }]
    }

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
    assert_equal "sfstandard", results[0][:author]
    assert_equal "https://x.com/sfstandard/status/99999", results[0][:url]
  end

  test "returns empty array for empty response" do
    assert_equal [], @service.send(:parse_search_results, {})
    assert_equal [], @service.send(:parse_search_results, nil)
  end

  test "deduplicates results by URL" do
    response = {
      "output" => [{
        "type" => "message",
        "content" => [{
          "type" => "output_text",
          "text" => "Check https://x.com/user/status/111 and also https://x.com/user/status/111 again"
        }]
      }]
    }

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
  end

  test "caps results at 10" do
    # Create response with many URLs
    urls = (1..15).map { |i| "https://x.com/user#{i}/status/#{i}" }.join(" and ")
    response = {
      "output" => [{
        "type" => "message",
        "content" => [{
          "type" => "output_text",
          "text" => "Found: #{urls}"
        }]
      }]
    }

    results = @service.send(:parse_search_results, response)
    assert_operator results.length, :<=, 10
  end

  # ─── Error handling ────────────────────────────────────────────

  test "returns empty array on API error" do
    @service.stubs(:call_grok_api).raises(RuntimeError, "Network timeout")

    result = @service.x_search(query: "test")
    assert_equal [], result
    # Count still incremented (search was attempted)
    assert_equal 1, @service.search_count
  end

  test "returns empty array for blank query" do
    # Service doesn't validate blank queries (tool does that), so it proceeds
    # but returns empty from the API stub
    @service.stubs(:call_grok_api).returns({})
    result = @service.x_search(query: "")
    assert_equal [], result
  end
end
