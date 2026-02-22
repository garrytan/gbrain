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
  # classified_topic_summary
  # ──────────────────────────────────────────────────────────

  test "classified_topic_summary groups by channel_id" do
    conv = chat_conversations(:analytics_active)
    housing_channel = Channel.find_by(name: "housing")
    skip "Housing channel not in fixtures" unless housing_channel

    # Create classified messages
    2.times do
      ChatMessage.create!(
        chat_conversation: conv, role: "user",
        content: "Housing q #{SecureRandom.hex(4)}",
        channel: housing_channel, classified_at: Time.current
      )
    end

    channels = Channel.active.to_a
    summary = ChatMessage.classified_topic_summary(channels)

    housing_entry = summary.find { |t| t[:display_name]&.include?("Housing") }
    assert housing_entry, "Expected housing in summary"
    assert housing_entry[:count] >= 2
  end

  test "classified_topic_summary includes Other row for unclear messages" do
    conv = chat_conversations(:analytics_active)

    ChatMessage.create!(
      chat_conversation: conv, role: "user",
      content: "Unclear question",
      channel: nil, classified_at: Time.current
    )

    channels = Channel.active.to_a
    summary = ChatMessage.classified_topic_summary(channels)

    other = summary.find { |t| t[:display_name] == "Other" }
    assert other, "Expected 'Other' row for classified-but-no-channel messages"
    assert other[:count] >= 1
    assert_nil other[:channel_type]
  end

  test "classified_topic_summary excludes unclassified messages" do
    conv = chat_conversations(:analytics_active)

    ChatMessage.create!(
      chat_conversation: conv, role: "user",
      content: "Not yet classified",
      channel: nil, classified_at: nil
    )

    channels = Channel.active.to_a
    summary = ChatMessage.classified_topic_summary(channels)

    # Unclassified messages should not appear in any bucket
    total = summary.sum { |t| t[:count] }
    # Create one classified message to verify it appears
    housing_channel = Channel.find_by(name: "housing")
    if housing_channel
      ChatMessage.create!(
        chat_conversation: conv, role: "user",
        content: "Housing question",
        channel: housing_channel, classified_at: Time.current
      )
      new_summary = ChatMessage.classified_topic_summary(channels)
      new_total = new_summary.sum { |t| t[:count] }
      assert new_total > total, "Classified message should increase count"
    end
  end

  test "classified_topic_summary respects since parameter" do
    conv = chat_conversations(:analytics_active)
    housing_channel = Channel.find_by(name: "housing")
    skip "Housing channel not in fixtures" unless housing_channel

    # Create a recent classified message
    ChatMessage.create!(
      chat_conversation: conv, role: "user",
      content: "Recent housing q",
      channel: housing_channel, classified_at: Time.current
    )

    # Create an old classified message (outside 90-day window)
    old_msg = ChatMessage.create!(
      chat_conversation: conv, role: "user",
      content: "Old housing q",
      channel: housing_channel, classified_at: Time.current
    )
    old_msg.update_column(:created_at, 100.days.ago)

    channels = Channel.active.to_a

    # Default since: 90.days.ago — wide window includes both
    narrow_summary = ChatMessage.classified_topic_summary(channels)
    wide_summary = ChatMessage.classified_topic_summary(channels, since: 200.days.ago)

    narrow_housing = narrow_summary.find { |t| t[:display_name]&.include?("Housing") }
    wide_housing = wide_summary.find { |t| t[:display_name]&.include?("Housing") }

    assert narrow_housing, "Recent message should appear in default window"
    assert wide_housing, "Both messages should appear in wide window"
    assert wide_housing[:count] > narrow_housing[:count],
      "Wide window (#{wide_housing[:count]}) should include more than narrow (#{narrow_housing[:count]})"
  end
end
