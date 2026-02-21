require "test_helper"

class FollowUpExtractionServiceTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    # Use conversation :two to avoid fixture follow-ups linked to :one
    @conversation = chat_conversations(:two)
    @conversation.update_columns(user_id: @user.id, message_count: 5)

    # Create enough messages for eligibility
    3.times do |i|
      role = i.even? ? "user" : "assistant"
      @conversation.chat_messages.create!(role: role, content: "Message #{i + 1}")
    end

    @reply = user_replies(:processed_reply)
    # Clean any fixture follow-ups linked to this reply
    FollowUp.where(user_reply: @reply).destroy_all

    @llm_response = {
      content: <<~JSON
        [
          {
            "prompt": "You mentioned wanting to attend a board meeting. Did you end up going?",
            "context": "User expressed interest in attending meetings",
            "topic_category": "civic",
            "priority": 1
          },
          {
            "prompt": "How is the safety situation in your neighborhood now?",
            "context": "User raised concerns about public safety",
            "topic_category": "issue",
            "priority": 0
          }
        ]
      JSON
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(@llm_response)
  end

  test "extracts follow-ups from ChatConversation" do
    service = FollowUpExtractionService.new(source: @conversation)
    result = service.extract!

    assert_equal 2, result.size
    assert_equal "civic", result.first.topic_category
    assert_equal 1, result.first.priority
    assert_equal @user, result.first.user
    assert_equal @conversation, result.first.chat_conversation
    assert_nil result.first.user_reply
    assert_in_delta 30.days.from_now, result.first.expires_at, 5.seconds
  end

  test "extracts follow-ups from UserReply" do
    service = FollowUpExtractionService.new(source: @reply)
    result = service.extract!

    assert_equal 2, result.size
    assert_equal @reply.user, result.first.user
    assert_equal @reply, result.first.user_reply
    assert_nil result.first.chat_conversation
  end

  test "idempotency - skips if follow-ups exist for ChatConversation" do
    FollowUp.create!(
      user: @user,
      chat_conversation: @conversation,
      prompt: "Existing follow-up",
      status: "pending"
    )

    service = FollowUpExtractionService.new(source: @conversation)
    result = service.extract!

    assert_empty result
  end

  test "idempotency - skips if follow-ups exist for UserReply" do
    FollowUp.create!(
      user: @reply.user,
      user_reply: @reply,
      prompt: "Existing follow-up",
      status: "pending"
    )

    service = FollowUpExtractionService.new(source: @reply)
    result = service.extract!

    assert_empty result
  end

  test "minimum message guard - skips conversations with fewer than 3 messages" do
    @conversation.update_columns(message_count: 2)

    service = FollowUpExtractionService.new(source: @conversation)
    result = service.extract!

    assert_empty result
  end

  test "empty array from LLM returns no follow-ups" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "[]" })

    service = FollowUpExtractionService.new(source: @conversation)
    result = service.extract!

    assert_empty result
  end

  test "handles JSON wrapped in markdown code fences" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "```json\n[{\"prompt\": \"Did you attend the meeting?\", \"context\": \"User wanted to go\", \"topic_category\": \"civic\", \"priority\": 1}]\n```"
    })

    service = FollowUpExtractionService.new(source: @conversation)
    result = service.extract!

    assert_equal 1, result.size
    assert_match(/attend the meeting/, result.first.prompt)
  end

  test "malformed JSON returns empty array" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "not valid json at all" })

    service = FollowUpExtractionService.new(source: @conversation)
    result = service.extract!

    assert_empty result
  end

  test "invalid topic_category falls back to personal" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '[{"prompt": "Test question?", "topic_category": "bogus_category", "priority": 0}]'
    })

    service = FollowUpExtractionService.new(source: @conversation)
    result = service.extract!

    assert_equal 1, result.size
    assert_equal "personal", result.first.topic_category
  end

  test "nil topic_category stays nil" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '[{"prompt": "Test question?", "priority": 0}]'
    })

    service = FollowUpExtractionService.new(source: @conversation)
    result = service.extract!

    assert_equal 1, result.size
    assert_nil result.first.topic_category
  end

  test "priority out of range is clamped" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '[{"prompt": "High priority?", "topic_category": "issue", "priority": 10}]'
    })

    service = FollowUpExtractionService.new(source: @conversation)
    result = service.extract!

    assert_equal 2, result.first.priority
  end

  test "negative priority is clamped to 0" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '[{"prompt": "Low priority?", "topic_category": "issue", "priority": -5}]'
    })

    service = FollowUpExtractionService.new(source: @conversation)
    result = service.extract!

    assert_equal 0, result.first.priority
  end

  test "expires_at set to 30 days from now" do
    service = FollowUpExtractionService.new(source: @conversation)
    result = service.extract!

    result.each do |follow_up|
      assert_in_delta 30.days.from_now, follow_up.expires_at, 5.seconds
    end
  end

  test "limits to 3 follow-ups even if LLM returns more" do
    four_items = 4.times.map { |i| { "prompt" => "Question #{i}?", "priority" => 0 } }
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: four_items.to_json })

    service = FollowUpExtractionService.new(source: @conversation)
    result = service.extract!

    assert_equal 3, result.size
  end

  test "unknown source type raises ArgumentError" do
    assert_raises(ArgumentError) do
      FollowUpExtractionService.new(source: "not a valid source")
    end
  end

  test "skips follow-ups with blank prompts" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '[{"prompt": "", "topic_category": "issue"}, {"prompt": "Valid question?", "topic_category": "civic"}]'
    })

    service = FollowUpExtractionService.new(source: @conversation)
    result = service.extract!

    assert_equal 1, result.size
    assert_equal "Valid question?", result.first.prompt
  end
end
