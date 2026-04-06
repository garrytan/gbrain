require "test_helper"

class PendingToolActionTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @conversation = @admin.chat_conversations.create!
  end

  def create_action(attrs = {})
    PendingToolAction.create!({
      chat_conversation: @conversation,
      user: @admin,
      tool_name: "test_tool",
      proposal_data: { foo: "bar" },
      preview_data: { summary: "Test action", changes: [] },
      expires_at: 1.hour.from_now
    }.merge(attrs))
  end

  test "requires tool_name" do
    action = PendingToolAction.new(
      chat_conversation: @conversation, user: @admin,
      proposal_data: {}, preview_data: {}
    )
    refute action.valid?
    assert action.errors[:tool_name].present?
  end

  test "requires valid status" do
    action = create_action
    action.status = "invalid"
    refute action.valid?
  end

  test "creates with valid attributes" do
    action = create_action
    assert action.persisted?
    assert_equal "pending", action.status
    assert_equal @admin, action.user
  end

  test "pending? returns true for pending status" do
    action = create_action
    assert action.pending?
  end

  test "pending? returns false after confirmation" do
    action = create_action
    action.update!(status: "confirmed")
    refute action.pending?
  end

  test "expired? returns true when expires_at is past" do
    action = create_action(expires_at: 1.hour.ago)
    assert action.expired?
  end

  test "expired? returns false when expires_at is future" do
    action = create_action(expires_at: 1.hour.from_now)
    refute action.expired?
  end

  test "expired? returns false when expires_at is nil" do
    action = create_action(expires_at: nil)
    refute action.expired?
  end

  test "confirmable? returns true when pending and not expired" do
    action = create_action
    assert action.confirmable?
  end

  test "confirmable? returns false when expired" do
    action = create_action(expires_at: 1.hour.ago)
    refute action.confirmable?
  end

  test "confirmable? returns false when already confirmed" do
    action = create_action
    action.update!(status: "confirmed")
    refute action.confirmable?
  end

  test "reject! changes status to rejected" do
    action = create_action
    action.reject!
    assert_equal "rejected", action.reload.status
  end

  test "confirm! raises when not confirmable" do
    action = create_action(expires_at: 1.hour.ago)
    assert_raises(RuntimeError) { action.confirm!(confirmed_by: @admin) }
  end

  test "pending scope returns only pending actions" do
    pending = create_action
    confirmed = create_action(status: "confirmed")
    rejected = create_action(status: "rejected")

    results = PendingToolAction.pending
    assert_includes results, pending
    refute_includes results, confirmed
    refute_includes results, rejected
  end

  test "belongs to chat_conversation" do
    action = create_action
    assert_equal @conversation, action.chat_conversation
  end

  test "belongs to user" do
    action = create_action
    assert_equal @admin, action.user
  end

  test "confirmed_by is optional" do
    action = create_action
    assert_nil action.confirmed_by
  end
end
