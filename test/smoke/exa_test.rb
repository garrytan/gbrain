require "test_helper"

# Smoke test for Exa API — makes real API calls.
# Run with: API_SMOKE=1 bin/test-lane test/smoke/exa_test.rb
class ExaSmokeTest < ActiveSupport::TestCase
  setup do
    skip "Skipping smoke test (set API_SMOKE=1 to run)" unless ENV["API_SMOKE"]
    ExaService.any_instance.unstub(:search)
  end

  test "search returns news results for a query" do
    service = ExaService.new(verbose: true)
    results = service.search(
      query: "housing policy California",
      num_results: 3,
      category: "news",
      start_date: 7.days.ago
    )

    assert results.is_a?(Array), "Expected array of results"
    assert results.length > 0, "Expected at least 1 result"

    first = results.first
    assert first[:title].present?, "Expected title"
    assert first[:url].present?, "Expected URL"
    assert first[:url].start_with?("http"), "Expected valid URL"

    # Text should be present when contents.text is requested
    assert first[:text].present?, "Expected text content from Exa"
    puts "\n[Exa Smoke] First result: #{first[:title]}"
    puts "[Exa Smoke] URL: #{first[:url]}"
    puts "[Exa Smoke] Text length: #{first[:text]&.length} chars"
    puts "[Exa Smoke] Summary: #{first[:summary]&.truncate(200)}"
  end
end
