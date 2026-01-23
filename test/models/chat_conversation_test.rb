require "test_helper"

class ChatConversationTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @conversation = @user.chat_conversations.create!(title: "Test Conversation")
  end

  test "soft_delete! sets user_deleted_at" do
    assert_nil @conversation.user_deleted_at

    @conversation.soft_delete!

    assert_not_nil @conversation.user_deleted_at
    assert @conversation.user_deleted?
  end

  test "visible scope excludes soft-deleted conversations" do
    visible_conv = @user.chat_conversations.create!(title: "Visible")
    deleted_conv = @user.chat_conversations.create!(title: "Deleted")
    deleted_conv.soft_delete!

    visible_conversations = @user.chat_conversations.visible

    assert_includes visible_conversations, visible_conv
    assert_includes visible_conversations, @conversation
    assert_not_includes visible_conversations, deleted_conv
  end

  test "user_deleted scope returns only soft-deleted conversations" do
    deleted_conv = @user.chat_conversations.create!(title: "Deleted")
    deleted_conv.soft_delete!

    deleted_conversations = @user.chat_conversations.user_deleted

    assert_includes deleted_conversations, deleted_conv
    assert_not_includes deleted_conversations, @conversation
  end

  test "user_deleted? returns false for non-deleted conversations" do
    assert_not @conversation.user_deleted?
  end
end
