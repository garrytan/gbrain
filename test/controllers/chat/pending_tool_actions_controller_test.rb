require "test_helper"

class Chat::PendingToolActionsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as @admin
    @conversation = @admin.chat_conversations.create!
    @action = PendingToolAction.create!(
      chat_conversation: @conversation,
      user: @admin,
      tool_name: "test_tool",
      proposal_data: { test: true },
      preview_data: { summary: "Create a test record", changes: [{ action: "CREATE", table: "tests", fields: { name: "test" } }] },
      expires_at: 1.hour.from_now
    )
  end

  test "confirm changes status to confirmed" do
    # Stub the executor to avoid "unknown tool" error
    PendingToolActionExecutor.stubs(:execute!).returns("Done")

    post confirm_chat_pending_tool_action_path(@action)
    assert_response :redirect

    @action.reload
    assert_equal "confirmed", @action.status
    assert_equal @admin, @action.confirmed_by
    assert @action.confirmed_at.present?
  end

  test "confirm requires admin" do
    non_admin = users(:verified_user)
    sign_in_as non_admin

    post confirm_chat_pending_tool_action_path(@action)
    assert_response :forbidden
  end

  test "confirm rejects already confirmed action" do
    @action.update!(status: "confirmed")

    post confirm_chat_pending_tool_action_path(@action)
    assert_response :redirect
  end

  test "confirm rejects expired action" do
    @action.update!(expires_at: 1.hour.ago)

    post confirm_chat_pending_tool_action_path(@action)
    assert_response :redirect

    @action.reload
    assert_equal "expired", @action.status
  end

  test "reject changes status to rejected" do
    post reject_chat_pending_tool_action_path(@action)
    assert_response :redirect

    @action.reload
    assert_equal "rejected", @action.status
  end

  test "reject requires admin" do
    non_admin = users(:verified_user)
    sign_in_as non_admin

    post reject_chat_pending_tool_action_path(@action)
    assert_response :forbidden
  end

  test "reject ignores already rejected action" do
    @action.update!(status: "rejected")

    post reject_chat_pending_tool_action_path(@action)
    assert_response :redirect
  end

  test "double-confirm is idempotent via optimistic locking" do
    PendingToolActionExecutor.stubs(:execute!).returns("Done")

    post confirm_chat_pending_tool_action_path(@action)
    assert_response :redirect

    # Second confirm sees it's already confirmed
    post confirm_chat_pending_tool_action_path(@action)
    assert_response :redirect
  end

  test "confirm requires authentication" do
    reset!  # clear session
    post confirm_chat_pending_tool_action_path(@action)
    assert_response :redirect  # redirects to login
  end
end
