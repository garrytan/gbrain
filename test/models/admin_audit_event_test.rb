require "test_helper"

class AdminAuditEventTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @regular = users(:regular_user)
    @session = @admin.sessions.create!(ip_address: "10.0.0.1", user_agent: "TestAgent")
    Current.session = @session
  end

  teardown do
    Current.reset
  end

  test "log! creates audit event with correct attributes" do
    event = AdminAuditEvent.log!(action: "block", target: @regular)

    assert_equal @admin, event.admin_user
    assert_equal "block", event.action
    assert_equal @regular, event.target_user
    assert_equal "User", event.target_type
    assert_equal @regular.id, event.target_id
    assert_equal "10.0.0.1", event.ip_address
    assert_equal({}, event.metadata)
  end

  test "log! handles Membership target — extracts user" do
    membership = @regular.membership || memberships(:verified_user_membership)
    event = AdminAuditEvent.log!(action: "approve", target: membership)

    assert_equal "Membership", event.target_type
    assert_equal membership.id, event.target_id
    assert_equal membership.user, event.target_user
  end

  test "log! stores metadata" do
    event = AdminAuditEvent.log!(
      action: "impersonate",
      target: @regular,
      metadata: { reason: "debugging user issue" }
    )

    assert_equal({ "reason" => "debugging user issue" }, event.metadata)
  end

  test "log! raises without active session" do
    Current.reset

    assert_raises(RuntimeError, "AdminAuditEvent.log! requires an active session") do
      AdminAuditEvent.log!(action: "block", target: @regular)
    end
  end

  test "log! works with nil target" do
    event = AdminAuditEvent.log!(action: "stop_impersonate")

    assert_equal @admin, event.admin_user
    assert_equal "stop_impersonate", event.action
    assert_nil event.target_user
    assert_nil event.target_type
    assert_nil event.target_id
  end

  test "action is required" do
    assert_raises(ActiveRecord::RecordInvalid) do
      AdminAuditEvent.create!(admin_user: @admin, action: nil)
    end
  end
end
