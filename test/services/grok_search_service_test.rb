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

  # ─── Strategy 1: Structured regex parsing ────────────────────────

  test "parses structured tweet results from grok response" do
    response = grok_response('@garrytan said: "Housing crisis is solvable" https://x.com/garrytan/status/12345')

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
    assert_equal "garrytan", results[0][:author]
    assert_includes results[0][:text], "Housing crisis is solvable"
    assert_includes results[0][:url], "x.com/garrytan/status/12345"
  end

  test "parses structured format with tweeted verb" do
    response = grok_response('@sfstandard tweeted: "Mayor Breed announces new policy" https://x.com/sfstandard/status/54321')

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
    assert_equal "sfstandard", results[0][:author]
    assert_includes results[0][:text], "Mayor Breed"
  end

  test "parses structured format with posted verb" do
    response = grok_response('@scott_wiener posted: "SB 35 is working" https://x.com/scott_wiener/status/11111')

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
    assert_equal "scott_wiener", results[0][:author]
  end

  test "parses structured format with smart quotes" do
    text = "@garrytan said: \u201CHousing crisis is solvable\u201D https://x.com/garrytan/status/12345"
    response = grok_response(text)

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
    assert_equal "garrytan", results[0][:author]
    assert_includes results[0][:text], "Housing crisis is solvable"
  end

  test "parses structured format with single smart quotes" do
    text = "@garrytan said: \u2018Build more housing\u2019 https://x.com/garrytan/status/12345"
    response = grok_response(text)

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
    assert_includes results[0][:text], "Build more housing"
  end

  test "parses multiple structured results" do
    text = <<~TEXT
      @garrytan said: "Housing crisis is solvable" https://x.com/garrytan/status/12345
      @sfstandard tweeted: "New housing data released" https://x.com/sfstandard/status/67890
    TEXT
    response = grok_response(text)

    results = @service.send(:parse_search_results, response)
    assert_equal 2, results.length
    assert_equal "garrytan", results[0][:author]
    assert_equal "sfstandard", results[1][:author]
  end

  # ─── Strategy 2: Line-by-line parsing ────────────────────────────

  test "parses line-by-line format with handle on one line and URL on next" do
    text = <<~TEXT
      Here are the results:

      @garrytan
      Housing is a supply problem. We need to build more.
      https://x.com/garrytan/status/12345
    TEXT
    response = grok_response(text)

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
    assert_equal "garrytan", results[0][:author]
    assert_includes results[0][:text], "Housing is a supply problem"
    assert_equal "https://x.com/garrytan/status/12345", results[0][:url]
  end

  test "parses line-by-line format extracts context from lines before URL" do
    text = <<~TEXT
      1. @sfstandard
      San Francisco sees record housing permits filed this quarter
      The city approved 2,400 units in Q1 alone
      https://x.com/sfstandard/status/99999
    TEXT
    response = grok_response(text)

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
    assert_equal "sfstandard", results[0][:author]
    assert_includes results[0][:text], "San Francisco sees record housing permits"
    assert_includes results[0][:text], "2,400 units"
  end

  test "line-by-line extracts handle from URL when no @handle in context" do
    text = <<~TEXT
      This tweet about YIMBY policies was widely shared:
      We need more housing in SF, not more bureaucracy.
      https://x.com/garrytan/status/55555
    TEXT
    response = grok_response(text)

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
    assert_equal "garrytan", results[0][:author]
    assert_includes results[0][:text], "more housing in SF"
  end

  test "line-by-line handles multiple tweets with mixed context" do
    text = <<~TEXT
      Results:

      @garrytan
      Build more housing
      https://x.com/garrytan/status/11111

      @scott_wiener
      SB 35 streamlines approvals
      https://x.com/scott_wiener/status/22222
    TEXT
    response = grok_response(text)

    results = @service.send(:parse_search_results, response)
    assert_equal 2, results.length
    assert_equal "garrytan", results[0][:author]
    assert_includes results[0][:text], "Build more housing"
    assert_equal "scott_wiener", results[1][:author]
    assert_includes results[1][:text], "SB 35"
  end

  test "line-by-line handles numbered list format" do
    text = <<~TEXT
      1. @garrytan - Build more housing now
      https://x.com/garrytan/status/11111

      2. @sfstandard - New housing data shows progress
      https://x.com/sfstandard/status/22222
    TEXT
    response = grok_response(text)

    results = @service.send(:parse_search_results, response)
    assert_equal 2, results.length
    assert_equal "garrytan", results[0][:author]
    assert_equal "sfstandard", results[1][:author]
  end

  test "line-by-line falls back to (see tweet) when no context available" do
    # URL on its own line with no meaningful context above
    text = <<~TEXT
      ---
      https://x.com/garrytan/status/11111
    TEXT
    response = grok_response(text)

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
    assert_equal "garrytan", results[0][:author]
    assert_equal "(see tweet)", results[0][:text]
  end

  # ─── Strategy 3: URL-only fallback ──────────────────────────────

  test "URL-only fallback when line-by-line also extracts no meaningful context" do
    # parse_urls_only is reached only when both structured and line-by-line return empty.
    # In practice, line-by-line catches most cases since it looks for x.com URLs too.
    # Test the method directly to verify it works.
    results = @service.send(:parse_urls_only, "https://x.com/sfstandard/status/99999")
    assert_equal 1, results.length
    assert_equal "sfstandard", results[0][:author]
    assert_equal "https://x.com/sfstandard/status/99999", results[0][:url]
    assert_equal "(see tweet)", results[0][:text]
  end

  test "line-by-line extracts context from inline URL with surrounding text" do
    response = grok_response("Here's a relevant tweet: https://x.com/sfstandard/status/99999")

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
    assert_equal "sfstandard", results[0][:author]
    assert_equal "https://x.com/sfstandard/status/99999", results[0][:url]
  end

  # ─── Edge cases & dedup ─────────────────────────────────────────

  test "returns empty array for empty response" do
    assert_equal [], @service.send(:parse_search_results, {})
    assert_equal [], @service.send(:parse_search_results, nil)
  end

  test "returns empty array for response with no output" do
    assert_equal [], @service.send(:parse_search_results, { "output" => [] })
  end

  test "returns empty array for response with non-message blocks" do
    response = { "output" => [{ "type" => "tool_use", "content" => [] }] }
    assert_equal [], @service.send(:parse_search_results, response)
  end

  test "deduplicates results by URL" do
    response = grok_response("Check https://x.com/user/status/111 and also https://x.com/user/status/111 again")

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
  end

  test "dedup across structured and line-by-line would not apply since structured wins" do
    # If structured matches, line-by-line is skipped entirely. This test verifies
    # that structured results with duplicate URLs are still deduped.
    text = <<~TEXT
      @garrytan said: "Build more" https://x.com/garrytan/status/111
      @garrytan said: "Build more housing" https://x.com/garrytan/status/111
    TEXT
    response = grok_response(text)

    results = @service.send(:parse_search_results, response)
    assert_equal 1, results.length
  end

  test "caps results at 10" do
    urls = (1..15).map { |i| "https://x.com/user#{i}/status/#{i}" }.join(" and ")
    response = grok_response("Found: #{urls}")

    results = @service.send(:parse_search_results, response)
    assert_operator results.length, :<=, 10
  end

  # ─── Mixed format in single response ────────────────────────────

  test "structured parsing handles mix of quoted and unquoted in same block" do
    text = <<~TEXT
      @garrytan said: "Housing crisis is solvable" https://x.com/garrytan/status/12345
      @sfstandard posted: New housing data https://x.com/sfstandard/status/67890
    TEXT
    response = grok_response(text)

    results = @service.send(:parse_search_results, response)
    # Both should be parsed by structured strategy
    assert_operator results.length, :>=, 1
    assert_equal "garrytan", results[0][:author]
  end

  test "multiple output_text blocks are concatenated" do
    response = {
      "output" => [{
        "type" => "message",
        "content" => [
          { "type" => "output_text", "text" => '@garrytan said: "Housing" https://x.com/garrytan/status/111' },
          { "type" => "output_text", "text" => '@sfstandard said: "News" https://x.com/sfstandard/status/222' }
        ]
      }]
    }

    results = @service.send(:parse_search_results, response)
    assert_equal 2, results.length
  end

  # ─── extract_output_text ────────────────────────────────────────

  test "extract_output_text joins multiple content blocks" do
    response = {
      "output" => [{
        "type" => "message",
        "content" => [
          { "type" => "output_text", "text" => "first block" },
          { "type" => "output_text", "text" => "second block" }
        ]
      }]
    }

    text = @service.send(:extract_output_text, response)
    assert_includes text, "first block"
    assert_includes text, "second block"
  end

  test "extract_output_text skips non-message blocks" do
    response = {
      "output" => [
        { "type" => "tool_use", "content" => [{ "type" => "output_text", "text" => "should skip" }] },
        { "type" => "message", "content" => [{ "type" => "output_text", "text" => "should include" }] }
      ]
    }

    text = @service.send(:extract_output_text, response)
    refute_includes text, "should skip"
    assert_includes text, "should include"
  end

  test "extract_output_text returns empty for no output" do
    assert_equal "", @service.send(:extract_output_text, { "output" => [] })
  end

  # ─── Individual strategy unit tests ─────────────────────────────

  test "parse_structured returns empty for text without @handle pattern" do
    results = @service.send(:parse_structured, "Just some random text about housing policy")
    assert_equal [], results
  end

  test "parse_structured handles no-verb pattern with just colon" do
    text = '@garrytan: "We need more housing" https://x.com/garrytan/status/12345'
    results = @service.send(:parse_structured, text)
    assert_equal 1, results.length
    assert_equal "garrytan", results[0][:author]
  end

  test "parse_line_by_line returns empty for text without x.com URLs" do
    results = @service.send(:parse_line_by_line, "Just some text\nwithout any URLs\nat all")
    assert_equal [], results
  end

  test "parse_line_by_line extracts handle from context over URL" do
    # When @handle appears in context, it should be preferred over the URL path handle
    text = "@realauthor\nSome tweet text here\nhttps://x.com/urlhandle/status/12345"
    results = @service.send(:parse_line_by_line, text)
    assert_equal 1, results.length
    assert_equal "realauthor", results[0][:author]
  end

  test "parse_urls_only extracts multiple URLs" do
    text = "See https://x.com/user1/status/111 and https://x.com/user2/status/222"
    results = @service.send(:parse_urls_only, text)
    assert_equal 2, results.length
    assert_equal "user1", results[0][:author]
    assert_equal "user2", results[1][:author]
  end

  test "parse_urls_only returns empty for no URLs" do
    results = @service.send(:parse_urls_only, "no urls here")
    assert_equal [], results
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
    @service.stubs(:call_grok_api).returns({})
    result = @service.x_search(query: "")
    assert_equal [], result
  end

  private

  # Helper to build a standard Grok API response shape from raw text
  def grok_response(text)
    {
      "output" => [{
        "type" => "message",
        "content" => [{
          "type" => "output_text",
          "text" => text
        }]
      }]
    }
  end
end
