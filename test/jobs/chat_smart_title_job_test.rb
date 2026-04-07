require "test_helper"

class ChatSmartTitleJobTest < ActiveJob::TestCase
  test "generates smart title for existing conversation" do
    conversation = chat_conversations(:one)
    conversation.expects(:generate_smart_title).once

    ChatConversation.stubs(:find_by).with(id: conversation.id).returns(conversation)

    ChatSmartTitleJob.perform_now(conversation.id)
  end

  test "handles missing conversation gracefully" do
    ChatConversation.stubs(:find_by).with(id: 999999).returns(nil)

    # Should not raise
    assert_nothing_raised do
      ChatSmartTitleJob.perform_now(999999)
    end
  end

  test "enqueues on critical queue" do
    assert_equal "realtime", ChatSmartTitleJob.new.queue_name
    assert_equal Priority::User::Waiting, ChatSmartTitleJob.priority
  end
end
