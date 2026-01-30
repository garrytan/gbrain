require "test_helper"

module Chat
  class ConversationsControllerTest < ActionDispatch::IntegrationTest
    include SessionTestHelper

    setup do
      @user = users(:verified_user)
      sign_in_as(@user)
    end

    test "index redirects to new conversation if user has none" do
      # Clear existing conversations
      @user.chat_conversations.destroy_all

      get chat_conversations_path

      assert_response :redirect
      assert_redirected_to chat_conversation_path(ChatConversation.last)
      assert_equal @user.id, ChatConversation.last.user_id
    end

    test "index shows most recent conversation" do
      conv = @user.chat_conversations.create!(title: "Test Conversation")

      get chat_conversations_path

      assert_response :success
      assert_select "span", text: "Your Political AI Agent"
    end

    test "show displays conversation" do
      conv = @user.chat_conversations.create!(title: "My Chat")

      get chat_conversation_path(conv)

      assert_response :success
    end

    test "show displays conversation title in header" do
      conv = @user.chat_conversations.create!(title: "Housing Questions")

      get chat_conversation_path(conv)

      assert_response :success
      assert_match /Housing Questions/, response.body
    end

    test "create makes new conversation and redirects" do
      assert_difference "@user.chat_conversations.count", 1 do
        post chat_conversations_path
      end

      assert_response :redirect
      assert_redirected_to chat_conversation_path(ChatConversation.last)
    end

    test "destroy soft deletes conversation" do
      conv = @user.chat_conversations.create!(title: "To Delete")

      delete chat_conversation_path(conv)

      assert_response :redirect
      conv.reload
      assert conv.user_deleted_at.present?
    end

    test "cannot access other user's conversation" do
      other_user = users(:admin_user)
      other_conv = other_user.chat_conversations.create!(title: "Private")

      get chat_conversation_path(other_conv)

      # Should get 404 or redirect, not success
      assert_response :not_found
    end

    test "cannot access deleted conversation" do
      conv = @user.chat_conversations.create!(title: "Deleted", user_deleted_at: Time.current)

      get chat_conversation_path(conv)

      assert_response :not_found
    end

    test "chat header shows hamburger and new chat icon" do
      conv = @user.chat_conversations.create!(title: "Test")

      get chat_conversation_path(conv)

      assert_response :success
      # Hamburger button
      assert_select "button[aria-label='Open conversations']"
      # New chat icon link
      assert_select "a[title='New chat']"
    end

    test "requires authentication" do
      sign_out

      get chat_conversations_path

      assert_response :redirect
    end

    private

    def sign_out
      delete session_path
    end
  end
end
