require "test_helper"

class ProcessFollowUpsJobTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    FollowUp.delete_all

    # Stub LLM to return follow-ups
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '[{"prompt": "Did you follow up on that?", "topic_category": "civic", "priority": 1}]'
    })
  end

  test "finds conversations idle > 1hr with 3+ messages and creates follow-ups" do
    conv = create_qualifying_conversation

    assert_difference "FollowUp.count", 1 do
      ProcessFollowUpsJob.perform_now
    end

    follow_up = FollowUp.last
    assert_equal conv, follow_up.chat_conversation
    assert_equal @user, follow_up.user
  end

  test "skips conversations updated within last hour" do
    conv = create_qualifying_conversation
    conv.update_columns(updated_at: 30.minutes.ago)

    assert_no_difference "FollowUp.count" do
      ProcessFollowUpsJob.perform_now
    end
  end

  test "skips conversations with fewer than 3 messages" do
    conv = create_qualifying_conversation
    conv.update_columns(message_count: 2)

    assert_no_difference "FollowUp.count" do
      ProcessFollowUpsJob.perform_now
    end
  end

  test "skips conversations with existing follow-ups" do
    conv = create_qualifying_conversation
    FollowUp.create!(user: @user, chat_conversation: conv, prompt: "Existing", status: "pending")

    assert_no_difference "FollowUp.count" do
      ProcessFollowUpsJob.perform_now
    end
  end

  test "finds processed UserReplies older than 1hr and creates follow-ups" do
    reply = UserReply.create!(
      user: @user, raw_body: "Housing policy thoughts",
      processing_status: "processed", from_email: "test@example.com"
    )
    reply.update_columns(created_at: 2.hours.ago)

    assert_difference "FollowUp.count", 1 do
      ProcessFollowUpsJob.perform_now
    end

    follow_up = FollowUp.last
    assert_equal reply, follow_up.user_reply
  end

  test "skips unprocessed UserReplies" do
    UserReply.create!(
      user: @user, raw_body: "Still pending",
      processing_status: "pending", from_email: "test@example.com"
    ).tap { |r| r.update_columns(created_at: 2.hours.ago) }

    assert_no_difference "FollowUp.count" do
      ProcessFollowUpsJob.perform_now
    end
  end

  test "skips UserReplies created within last hour" do
    UserReply.create!(
      user: @user, raw_body: "Too recent",
      processing_status: "processed", from_email: "test@example.com"
    )

    assert_no_difference "FollowUp.count" do
      ProcessFollowUpsJob.perform_now
    end
  end

  test "handles LLM errors gracefully" do
    create_qualifying_conversation
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("LLM error"))

    assert_nothing_raised { ProcessFollowUpsJob.perform_now }
  end

  test "skips UserReplies with no user" do
    reply = UserReply.create!(
      user: nil, raw_body: "Anonymous reply",
      processing_status: "processed", from_email: "unknown@example.com"
    )
    reply.update_columns(created_at: 2.hours.ago)

    assert_no_difference "FollowUp.count" do
      ProcessFollowUpsJob.perform_now
    end
  end

  private

  def create_qualifying_conversation
    conv = ChatConversation.create!(user: @user, title: "Test conversation", message_count: 5)
    3.times do |i|
      role = i.even? ? "user" : "assistant"
      conv.chat_messages.create!(role: role, content: "msg #{i}")
    end
    # Set updated_at AFTER creating messages (chat_messages touch: true updates it)
    conv.update_columns(updated_at: 2.hours.ago)
    conv
  end
end
