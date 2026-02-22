require "test_helper"

class ChatMessageClassifierServiceTest < ActiveSupport::TestCase
  setup do
    @service = ChatMessageClassifierService.new(verbose: false)
    # Use a fresh conversation to avoid fixture messages interfering
    @conversation = ChatConversation.create!(user: users(:verified_user), title: "Test conv")
  end

  # ─────────────────────────────────────────────────────────
  # Haiku model verification
  # ─────────────────────────────────────────────────────────

  test "uses Haiku model for classification" do
    mock_adapter = mock("adapter")
    mock_adapter.stubs(:chat).returns({
      content: '[{"index": 1, "channel": "housing", "confidence": "high", "reasoning": "about housing"}]'
    })
    AnthropicAdapter.expects(:new).with(model: AnthropicAdapter::MODEL_HAIKU).returns(mock_adapter)

    service = ChatMessageClassifierService.new
    # Create an unclassified user message
    msg = ChatMessage.create!(
      chat_conversation: @conversation,
      role: "user",
      content: "What about housing policy?"
    )

    service.classify_conversation(@conversation)
    msg.reload
    assert_not_nil msg.classified_at
  end

  # ─────────────────────────────────────────────────────────
  # classify_conversation
  # ─────────────────────────────────────────────────────────

  test "sets channel_id and classified_at on user messages" do
    msg = ChatMessage.create!(
      chat_conversation: @conversation,
      role: "user",
      content: "What about housing in SF?"
    )

    # Stub LLM to return housing channel
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '[{"index": 1, "channel": "housing", "confidence": "high", "reasoning": "about housing"}]'
    })

    @service.classify_conversation(@conversation)
    msg.reload

    assert_not_nil msg.classified_at
    housing_channel = Channel.find_by(name: "housing")
    assert_equal housing_channel.id, msg.channel_id if housing_channel
  end

  test "skips assistant and system messages" do
    assistant_msg = ChatMessage.create!(
      chat_conversation: @conversation,
      role: "assistant",
      content: "Here is some info about housing..."
    )
    user_msg = ChatMessage.create!(
      chat_conversation: @conversation,
      role: "user",
      content: "Tell me about crime stats"
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '[{"index": 1, "channel": "public_safety", "confidence": "high", "reasoning": "crime topic"}]'
    })

    @service.classify_conversation(@conversation)

    assistant_msg.reload
    user_msg.reload

    assert_nil assistant_msg.classified_at, "Assistant messages should not be classified"
    assert_not_nil user_msg.classified_at, "User message should be classified"
  end

  test "idempotent - skips already classified messages" do
    msg = ChatMessage.create!(
      chat_conversation: @conversation,
      role: "user",
      content: "What about housing?",
      classified_at: 1.hour.ago,
      channel: Channel.find_by(name: "housing")
    )

    # LLM should never be called
    AnthropicAdapter.any_instance.expects(:chat).never

    result = @service.classify_conversation(@conversation)
    assert_equal 0, result[:total]
  end

  test "handles empty conversations" do
    empty_conv = ChatConversation.create!(user: users(:verified_user), title: "Empty")

    result = @service.classify_conversation(empty_conv)
    assert_equal 0, result[:total]
  end

  test "handles ignored classification (classified_at set, channel_id nil)" do
    msg = ChatMessage.create!(
      chat_conversation: @conversation,
      role: "user",
      content: "What's for lunch?"
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '[{"index": 1, "channel": null, "confidence": "low", "reasoning": "not political"}]'
    })

    @service.classify_conversation(@conversation)
    msg.reload

    assert_not_nil msg.classified_at, "classified_at should be set even for unclear"
    assert_nil msg.channel_id, "channel_id should be nil for unclear messages"
  end

  # ─────────────────────────────────────────────────────────
  # classify_pending (backfill)
  # ─────────────────────────────────────────────────────────

  test "classify_pending processes messages across conversations" do
    conv2 = ChatConversation.create!(user: users(:verified_user), title: "Second conv")
    msg1 = ChatMessage.create!(chat_conversation: @conversation, role: "user", content: "Housing question")
    msg2 = ChatMessage.create!(chat_conversation: conv2, role: "user", content: "Crime question")

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '[{"index": 1, "channel": "housing", "confidence": "high", "reasoning": "housing"}, {"index": 2, "channel": "public_safety", "confidence": "high", "reasoning": "crime"}]'
    })

    result = @service.classify_pending(limit: 100)

    assert result[:classified] >= 2
    msg1.reload
    msg2.reload
    assert_not_nil msg1.classified_at
    assert_not_nil msg2.classified_at
  end

  # ─────────────────────────────────────────────────────────
  # Integration: classify → classified_topic_summary
  # ─────────────────────────────────────────────────────────

  test "classified messages appear in classified_topic_summary" do
    housing_channel = Channel.find_by(name: "housing")
    skip "Housing channel not in fixtures" unless housing_channel

    # Create classified messages
    3.times do
      ChatMessage.create!(
        chat_conversation: @conversation,
        role: "user",
        content: "Housing question #{SecureRandom.hex(4)}",
        channel: housing_channel,
        classified_at: Time.current
      )
    end

    # One unclear message (classified but no channel)
    ChatMessage.create!(
      chat_conversation: @conversation,
      role: "user",
      content: "Random question",
      channel: nil,
      classified_at: Time.current
    )

    channels = Channel.active.to_a
    summary = ChatMessage.classified_topic_summary(channels)

    housing_entry = summary.find { |t| t[:display_name]&.include?("Housing") }
    assert housing_entry, "Expected housing channel in summary"
    assert housing_entry[:count] >= 3

    other_entry = summary.find { |t| t[:display_name] == "Other" }
    assert other_entry, "Expected 'Other' row for unclear messages"
    assert other_entry[:count] >= 1
  end
end
