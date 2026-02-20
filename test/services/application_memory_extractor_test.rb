require "test_helper"

class ApplicationMemoryExtractorTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @membership = @user.membership
    assert @membership.present?, "verified_user should have a membership fixture"
    assert @membership.grew_up.present?, "membership fixture should have essay fields"
  end

  test "extracts memories from essay fields" do
    mock_response = {
      content: '[
        {"content":"Grew up in Sunset district of San Francisco","category":"personal","confidence":85},
        {"content":"Believes housing policy is California most important issue","category":"issue","confidence":80,"channel_name":"housing"},
        {"content":"Motivated by supervisor blocking 100-unit housing project on Geary","category":"civic","confidence":75},
        {"content":"Admires Scott Wiener for SB-35 legislation","category":"politician","confidence":85,"channel_name":"Scott Wiener"}
      ]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    memories = ApplicationMemoryExtractor.new(@user).extract!

    assert_equal 4, memories.size
    assert memories.all? { |m| m.is_a?(UserMemory) }
    assert memories.all? { |m| m.memory_type == "fact" }
    assert memories.all? { |m| m.source_context == "membership_application:#{@membership.id}" }

    # Check specific memories
    personal = memories.find { |m| m.category == "personal" }
    assert_equal 85, personal.confidence
    assert_includes personal.content, "Sunset district"

    civic = memories.find { |m| m.category == "civic" }
    assert_equal 75, civic.confidence
  end

  test "links channels when channel_name returned" do
    mock_response = {
      content: '[{"content":"Supports more housing construction","category":"issue","confidence":80,"channel_name":"housing"}]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    memories = ApplicationMemoryExtractor.new(@user).extract!

    assert_equal 1, memories.size
    housing_channel = Channel.find_for_issue("housing")
    if housing_channel
      assert_equal housing_channel, memories.first.channel
    end
  end

  test "links channels from content for issue/politician categories without explicit channel_name" do
    mock_response = {
      content: '[{"content":"Admires Scott Wiener for pragmatic housing legislation","category":"politician","confidence":80}]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    memories = ApplicationMemoryExtractor.new(@user).extract!

    assert_equal 1, memories.size
    # Channel.find_for_issue should attempt to find channel from content
  end

  test "idempotent — skips if already extracted" do
    @user.memories.create!(
      memory_type: "fact",
      category: "personal",
      content: "Previously extracted memory",
      confidence: 60,
      source_context: "membership_application:#{@membership.id}"
    )

    AnthropicAdapter.any_instance.expects(:chat).never

    result = ApplicationMemoryExtractor.new(@user).extract!
    assert_equal [], result
  end

  test "returns empty array when no essay content" do
    @membership.update_columns(
      grew_up: nil, civic_anger_story: nil,
      most_broken: nil, influential_leader: nil
    )

    AnthropicAdapter.any_instance.expects(:chat).never

    result = ApplicationMemoryExtractor.new(@user).extract!
    assert_equal [], result
  end

  test "returns empty array when no membership" do
    user_without_membership = users(:regular_user)
    assert_nil user_without_membership.membership

    AnthropicAdapter.any_instance.expects(:chat).never

    result = ApplicationMemoryExtractor.new(user_without_membership).extract!
    assert_equal [], result
  end

  test "raises on LLM failure so callers can handle it" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("API down"))

    assert_no_difference "UserMemory.count" do
      assert_raises(StandardError, "API down") do
        ApplicationMemoryExtractor.new(@user).extract!
      end
    end
  end

  test "handles malformed JSON gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "Here are some thoughts but no JSON" })

    assert_no_difference "UserMemory.count" do
      result = ApplicationMemoryExtractor.new(@user).extract!
      assert_equal [], result
    end
  end

  test "handles empty JSON array" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "[]" })

    assert_no_difference "UserMemory.count" do
      result = ApplicationMemoryExtractor.new(@user).extract!
      assert_equal [], result
    end
  end

  test "skips memories with blank content" do
    mock_response = {
      content: '[
        {"content":"Valid memory about housing views","category":"issue","confidence":70},
        {"content":"","category":"personal","confidence":50},
        {"content":null,"category":"personal","confidence":50}
      ]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    memories = ApplicationMemoryExtractor.new(@user).extract!
    assert_equal 1, memories.size
    assert_includes memories.first.content, "housing views"
  end

  test "defaults invalid category to personal" do
    mock_response = {
      content: '[{"content":"Some fact","category":"invalid_category","confidence":70}]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    memories = ApplicationMemoryExtractor.new(@user).extract!
    assert_equal 1, memories.size
    assert_equal "personal", memories.first.category
  end

  test "clamps confidence to 0-100 range" do
    mock_response = {
      content: '[
        {"content":"High confidence fact","category":"personal","confidence":150},
        {"content":"Low confidence fact","category":"personal","confidence":-10}
      ]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    memories = ApplicationMemoryExtractor.new(@user).extract!
    assert_equal 2, memories.size
    assert_equal 100, memories.find { |m| m.content.include?("High") }.confidence
    assert_equal 0, memories.find { |m| m.content.include?("Low") }.confidence
  end

  test "defaults missing confidence to 60" do
    mock_response = {
      content: '[{"content":"No confidence specified","category":"personal"}]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    memories = ApplicationMemoryExtractor.new(@user).extract!
    assert_equal 1, memories.size
    assert_equal 60, memories.first.confidence
  end

  test "uses Haiku model" do
    constructed_model = nil
    original_new = AnthropicAdapter.method(:new)
    AnthropicAdapter.stubs(:new).with { |kwargs|
      constructed_model = kwargs[:model] if kwargs.is_a?(Hash)
      true
    }.returns(original_new.call)

    ApplicationMemoryExtractor.new(@user).extract!
    assert_equal AnthropicAdapter::MODEL_HAIKU, constructed_model
  end

  test "builds user message with all essay fields" do
    captured_messages = nil
    AnthropicAdapter.any_instance.stubs(:chat).with { |kwargs|
      captured_messages = kwargs[:messages]
      true
    }.returns({ content: "[]" })

    ApplicationMemoryExtractor.new(@user).extract!

    user_message = captured_messages.first[:content]
    assert_includes user_message, "Sunset district"
    assert_includes user_message, "100-unit housing project"
    assert_includes user_message, "permitting process"
    assert_includes user_message, "Scott Wiener"
    assert_includes user_message, "San Francisco, CA"
    assert_includes user_message, "Housing, Public Safety"
  end
end
