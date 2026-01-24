require "test_helper"

class FeedTools::SearchRecentContentToolTest < ActiveSupport::TestCase
  test "requires query parameter" do
    tool = FeedTools::SearchRecentContentTool.new(user: nil)

    # Should not raise, but return empty results for blank query
    results = tool.call({ "query" => "" })

    assert_equal [], results
  end

  test "respects since_days parameter" do
    tool = FeedTools::SearchRecentContentTool.new(user: nil)

    # This test mainly validates the interface - actual semantic search requires embeddings
    results = tool.call({ "query" => "housing", "since_days" => 1 })

    assert results.is_a?(Array)
  end

  test "respects limit parameter" do
    tool = FeedTools::SearchRecentContentTool.new(user: nil)

    results = tool.call({ "query" => "test", "limit" => 5 })

    assert results.length <= 5
  end
end
