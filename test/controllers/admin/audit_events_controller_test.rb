require "test_helper"

class Admin::AuditEventsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @regular = users(:regular_user)
    sign_in_as(@admin)

    # Create some audit events
    AdminAuditEvent.create!(
      admin_user: @admin,
      target_user: @regular,
      action: "block_user",
      target_type: "User",
      target_id: @regular.id,
      ip_address: "127.0.0.1"
    )
    AdminAuditEvent.create!(
      admin_user: @admin,
      target_user: @regular,
      action: "approve_membership",
      target_type: "Membership",
      target_id: @regular.membership&.id,
      ip_address: "127.0.0.1"
    )
  end

  test "index renders successfully" do
    get admin_audit_events_path
    assert_response :success
    assert_select "h1", "Audit Log"
  end

  test "index shows audit events" do
    get admin_audit_events_path
    assert_response :success
    assert_match "Block User", response.body
    assert_match "Approve Membership", response.body
  end

  test "index filters by action type" do
    get admin_audit_events_path(action_type: "block_user")
    assert_response :success
    # Table should show block_user but not approve_membership
    # (Note: "Approve Membership" appears in the filter dropdown, so check table badges)
    assert_select "tbody .badge-danger", text: "Block User"
    assert_select "tbody .badge-success", count: 0
  end

  test "index filters by user_id" do
    other_admin = users(:admin_user)
    # Events involve @regular as target — filtering by regular user should show them
    get admin_audit_events_path(user_id: @regular.id)
    assert_response :success
    assert_match "Block User", response.body
  end

  test "non-admin cannot access audit events" do
    sign_in_as(@regular)
    get admin_audit_events_path
    assert_redirected_to root_path
  end
end
