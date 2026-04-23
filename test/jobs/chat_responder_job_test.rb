require "test_helper"

class ChatResponderJobTest < ActiveJob::TestCase
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    @post = Post.create!(title: "Responder Job Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current,
      structured_content: { "body" => "body" })
    @conversation = ChatConversation.create!(user: @admin,
      context_type: "Post", context_id: @post.id)
    @user_message = @conversation.add_user_message("Tighten the lead")
  end

  test "invokes ChatResponderService with skip_user_message" do
    service = mock
    service.expects(:call).returns({ content: "ok" })
    ChatResponderService.expects(:new).with(
      conversation: @conversation,
      user_message: @user_message.content,
      skip_user_message: true,
    ).returns(service)

    ChatResponderJob.new.perform(conversation_id: @conversation.id, user_message_id: @user_message.id)
  end

  test "idempotent on retry when assistant message already exists" do
    @conversation.add_assistant_message("already replied")
    ChatResponderService.expects(:new).never

    ChatResponderJob.new.perform(conversation_id: @conversation.id, user_message_id: @user_message.id)
  end

  test "captures errors and persists fallback assistant message" do
    service = mock
    service.expects(:call).raises("LLM boom")
    ChatResponderService.stubs(:new).returns(service)

    assert_raises(RuntimeError) do
      ChatResponderJob.new.perform(conversation_id: @conversation.id, user_message_id: @user_message.id)
    end

    last = @conversation.chat_messages.where(role: "assistant").last
    assert_not_nil last
    assert_match(/error/i, last.content)
    assert_equal "LLM boom", last.metadata["error_message"]
  end
end
