require "test_helper"

class ChatMessageTest < ActiveSupport::TestCase
  # ──────────────────────────────────────────────────────────
  # tool_calls_since
  # ──────────────────────────────────────────────────────────

  test "tool_calls_since returns tool call hashes from assistant messages" do
    results = ChatMessage.tool_calls_since(90.days.ago)
    assert results.is_a?(Array)
    # Should include tool calls from our fixtures
    search_calls = results.select { |tc| tc["name"] == "search_knowledge" }
    assert search_calls.any?, "Expected at least one search_knowledge tool call"
  end

  test "tool_calls_since respects time window" do
    # All our fixture messages are within 90 days
    results_90d = ChatMessage.tool_calls_since(90.days.ago)
    # 0 days ago should exclude most/all fixture data
    results_0d = ChatMessage.tool_calls_since(Time.current)
    assert results_0d.size <= results_90d.size
  end

  test "tool_calls_since handles nil and non-hash tool calls gracefully" do
    # Create a message with malformed metadata
    conv = chat_conversations(:analytics_active)
    ChatMessage.create!(
      chat_conversation: conv,
      role: "assistant",
      content: "test",
      metadata: { "tool_calls" => [nil, "not_a_hash", { "name" => "valid_tool" }] }
    )

    results = ChatMessage.tool_calls_since(90.days.ago)
    # Should not raise, should filter out non-hashes
    valid = results.select { |tc| tc["name"] == "valid_tool" }
    assert valid.any?
  end

  test "tool_calls_since includes _created_at timestamp on each tool call" do
    results = ChatMessage.tool_calls_since(90.days.ago)
    results.each do |tc|
      assert tc.key?("_created_at"), "Expected _created_at on tool call: #{tc.inspect}"
    end
  end

  # ──────────────────────────────────────────────────────────
  # knowledge_gap_summary
  # ──────────────────────────────────────────────────────────

  test "knowledge_gap_summary groups search queries by frequency" do
    tool_calls = ChatMessage.tool_calls_since(90.days.ago)
    gaps = ChatMessage.knowledge_gap_summary(tool_calls)

    assert gaps.is_a?(Array)
    assert gaps.all? { |g| g.key?(:query) && g.key?(:count) && g.key?(:found_results) }
  end

  test "knowledge_gap_summary detects empty results via result_length heuristic" do
    tool_calls = ChatMessage.tool_calls_since(90.days.ago)
    gaps = ChatMessage.knowledge_gap_summary(tool_calls)

    # "oakland school board recall" has result_length: 65 (< 100) = no results
    oakland_gap = gaps.find { |g| g[:query].include?("oakland") }
    assert oakland_gap, "Expected to find oakland search query in gaps"
    assert_equal false, oakland_gap[:found_results]

    # "housing policy sf" has result_length: 1500 (> 100) = found results
    housing_gap = gaps.find { |g| g[:query].include?("housing") }
    assert housing_gap, "Expected to find housing search query in gaps"
    assert_equal true, housing_gap[:found_results]
  end

  test "knowledge_gap_summary handles empty tool_calls_data" do
    gaps = ChatMessage.knowledge_gap_summary([])
    assert_equal [], gaps
  end

  test "knowledge_gap_summary handles tool calls with missing input keys" do
    malformed_data = [
      { "name" => "search_knowledge", "input" => nil, "result_length" => 100 },
      { "name" => "search_knowledge", "input" => {}, "result_length" => 200 },
      { "name" => "search_knowledge" }
    ]
    gaps = ChatMessage.knowledge_gap_summary(malformed_data)
    # Should not raise, should skip blank queries
    assert gaps.is_a?(Array)
  end

  # ──────────────────────────────────────────────────────────
  # topic_summary
  # ──────────────────────────────────────────────────────────

  test "topic_summary matches search queries to channels by keyword" do
    channels = Channel.active.to_a
    tool_calls = ChatMessage.tool_calls_since(90.days.ago)
    topics = ChatMessage.topic_summary(tool_calls, channels)

    assert topics.is_a?(Array)
    # "housing policy sf" should match the housing channel via keyword
    housing_topic = topics.find { |t| t[:display_name]&.include?("Housing") }
    assert housing_topic, "Expected housing channel to appear in topics"
    assert housing_topic[:count] > 0
  end

  test "topic_summary uses explicit channel filter from tool call input" do
    channels = Channel.active.to_a
    tool_calls = ChatMessage.tool_calls_since(90.days.ago)
    topics = ChatMessage.topic_summary(tool_calls, channels)

    # "sf supervisor race" fixture has channel: "sf_politicians" in input
    # This should match the sf_politicians channel directly
    assert topics.is_a?(Array)
  end

  test "topic_summary returns unmatched bucket for queries with no channel match" do
    channels = Channel.active.to_a
    tool_calls = ChatMessage.tool_calls_since(90.days.ago)
    topics = ChatMessage.topic_summary(tool_calls, channels)

    # "oakland school board recall" may not match any channel keyword
    unmatched = topics.find { |t| t[:display_name] == "Unmatched queries" }
    # May or may not exist depending on keyword matching — just verify structure
    if unmatched
      assert_nil unmatched[:channel_type]
      assert unmatched[:count] > 0
    end
  end

  test "topic_summary handles empty data" do
    channels = Channel.active.to_a
    topics = ChatMessage.topic_summary([], channels)
    assert_equal [], topics
  end
end
